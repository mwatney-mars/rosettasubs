import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PersistentSubtitleCache } from '../src/cache';
import { metrics } from '../src/metrics';
import { fetchAndNormalizeSubtitle } from '../src/providers/fetcher';
import { fetchRawSubtitles, getStremioSubtitles } from '../src/providers';
import {
  resetNextEpisodePrefetchForTest,
  scheduleNextEpisodePrefetch
} from '../src/providers/nextEpisodePrefetch';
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
        releaseName: null,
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

  it('fast-paths no-videoHash searches with >=2 distinct archived blobs, keeps hash searches checking upstream, and dedupes ep N+1 prefetch', async () => {
    const sha1 = '1'.repeat(64);
    const sha2 = '2'.repeat(64);
    const prevFp = process.env.LOCAL_ARCHIVE_FAST_PATH;
    const prevCap = process.env.EP_PREFETCH_DAILY_CAP;
    const prevInterval = process.env.EP_PREFETCH_INTERVAL_MS;
    try {
      delete process.env.LOCAL_ARCHIVE_FAST_PATH;
      process.env.EP_PREFETCH_INTERVAL_MS = '0';
      process.env.EP_PREFETCH_DAILY_CAP = '5';
      resetNextEpisodePrefetchForTest();

      const findSpy = vi.spyOn(subtitleArchive, 'findByMedia').mockImplementation(({ episode }) => {
        if (episode === 2) return [];
        return [
          {
            imdbId: 'tt1111111',
            season: 1,
            episode: 1,
            lang: 'pob',
            videoHash: null,
            provider: 'osv3',
            canonicalUrl: 'https://subs5.strem.io/1',
            releaseName: 'Show.S01E01.1080p.BluRay.x264-YIFY',
            blobSha256: sha1,
            cueCount: 10,
            createdAt: Date.now()
          },
          {
            imdbId: 'tt1111111',
            season: 1,
            episode: 1,
            lang: 'pob',
            videoHash: null,
            provider: 'wyzie',
            canonicalUrl: 'https://sub.wyzie.io/2',
            releaseName: 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H264-FLUX',
            blobSha256: sha2,
            cueCount: 10,
            createdAt: Date.now()
          }
        ];
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
      );

      // 1. No videoHash + >=2 distinct archived blobs -> fast-path (0 network calls) and ranks matching release first
      const noHash = await fetchRawSubtitles(
        {
          type: 'series',
          imdbId: 'tt1111111',
          season: 1,
          episode: 1,
          filename: 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H264-FLUX.mkv',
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
      expect(noHash).toHaveLength(2);
      expect(noHash.every((r) => r.downloadUrl.startsWith('archive://'))).toBe(true);
      expect(noHash[0].downloadUrl).toBe(`archive://${sha2}`);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Duplicate blob (same sha256 twice) must NOT trigger no-videoHash fast-path
      findSpy.mockImplementation(({ episode }) => {
        if (episode === 2) return [];
        return [
          {
            imdbId: 'tt2222222',
            season: 1,
            episode: 1,
            lang: 'pob',
            videoHash: null,
            provider: 'osv3',
            canonicalUrl: 'https://subs5.strem.io/a',
            releaseName: null,
            blobSha256: sha1,
            cueCount: 10,
            createdAt: Date.now()
          },
          {
            imdbId: 'tt2222222',
            season: 1,
            episode: 1,
            lang: 'pob',
            videoHash: null,
            provider: 'wyzie',
            canonicalUrl: 'https://sub.wyzie.io/b',
            releaseName: null,
            blobSha256: sha1,
            cueCount: 10,
            createdAt: Date.now()
          }
        ];
      });
      await fetchRawSubtitles(
        { type: 'series', imdbId: 'tt2222222', season: 1, episode: 1, languages: ['pob'] },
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
      expect(fetchSpy).toHaveBeenCalled();

      // 3. With videoHash (non-exact) -> still checks upstream for hashMatch sync
      fetchSpy.mockClear();
      findSpy.mockReturnValue([
        {
          imdbId: 'tt3333333',
          season: 1,
          episode: 1,
          lang: 'pob',
          videoHash: '1111111111111111',
          provider: 'osv3',
          canonicalUrl: 'https://subs5.strem.io/1',
          releaseName: null,
          blobSha256: sha1,
          cueCount: 10,
          createdAt: Date.now()
        },
        {
          imdbId: 'tt3333333',
          season: 1,
          episode: 1,
          lang: 'pob',
          videoHash: '2222222222222222',
          provider: 'wyzie',
          canonicalUrl: 'https://sub.wyzie.io/2',
          releaseName: null,
          blobSha256: sha2,
          cueCount: 10,
          createdAt: Date.now()
        }
      ]);
      await fetchRawSubtitles(
        {
          type: 'series',
          imdbId: 'tt3333333',
          season: 1,
          episode: 1,
          videoHash: 'ffffffffffffffff',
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
      expect(fetchSpy).toHaveBeenCalled();

      // 4. ep N+1 prefetch queues once and skips duplicates & already-archived episodes
      findSpy.mockImplementation(({ episode }) => (episode === 2 ? [] : [
        {
          imdbId: 'tt4444444',
          season: 1,
          episode: 3,
          lang: 'pob',
          videoHash: null,
          provider: 'osv3',
          canonicalUrl: 'https://subs5.strem.io/3',
          releaseName: null,
          blobSha256: sha1,
          cueCount: 10,
          createdAt: Date.now()
        }
      ]));
      expect(
        scheduleNextEpisodePrefetch({ imdbId: 'tt4444444', season: 1, episode: 2, lang: 'pob' }, { force: true })
      ).toBe(true);
      expect(
        scheduleNextEpisodePrefetch({ imdbId: 'tt4444444', season: 1, episode: 2, lang: 'pob' }, { force: true })
      ).toBe(false);
      expect(
        scheduleNextEpisodePrefetch({ imdbId: 'tt4444444', season: 1, episode: 3, lang: 'pob' }, { force: true })
      ).toBe(false);
    } finally {
      resetNextEpisodePrefetchForTest();
      if (prevFp === undefined) delete process.env.LOCAL_ARCHIVE_FAST_PATH;
      else process.env.LOCAL_ARCHIVE_FAST_PATH = prevFp;
      if (prevCap === undefined) delete process.env.EP_PREFETCH_DAILY_CAP;
      else process.env.EP_PREFETCH_DAILY_CAP = prevCap;
      if (prevInterval === undefined) delete process.env.EP_PREFETCH_INTERVAL_MS;
      else process.env.EP_PREFETCH_INTERVAL_MS = prevInterval;
    }
  });

  it('migrates legacy subtitles table without release_name and preserves releaseName on conflict', async () => {
    const Database = (await import('better-sqlite3')).default;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-archive-mig-'));
    const dbPath = path.join(tmpDir, 'index.db');
    const blobsDir = path.join(tmpDir, 'blobs');
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE blobs (sha256 TEXT PRIMARY KEY, gz_bytes INTEGER NOT NULL, cue_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        CREATE TABLE subtitles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          imdb_id TEXT NOT NULL,
          season_key INTEGER NOT NULL DEFAULT -1,
          episode_key INTEGER NOT NULL DEFAULT -1,
          lang TEXT NOT NULL,
          video_hash TEXT,
          provider TEXT NOT NULL,
          canonical_url TEXT NOT NULL,
          blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
          qa_ok INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          UNIQUE(canonical_url, season_key, episode_key)
        );
      `);
      legacy.close();

      const store = new SubtitleArchiveStore({ dbPath, blobsDir, enabledInTest: true });
      const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello release\n';
      expect(
        store.recordSubtitle({
          imdbId: 'tt5555555',
          lang: 'pob',
          provider: 'osv3',
          canonicalUrl: 'https://subs5.strem.io/rel1',
          releaseName: 'Movie.2024.1080p.NF.WEB-DL-NTb',
          srt,
          cueCount: 1,
          qaOk: true
        }).stored
      ).toBe(true);
      // Upsert without releaseName must preserve existing release_name via COALESCE
      store.recordSubtitle({
        imdbId: 'tt5555555',
        lang: 'pob',
        provider: 'osv3',
        canonicalUrl: 'https://subs5.strem.io/rel1',
        srt,
        cueCount: 1,
        qaOk: true
      });
      const hits = store.findByMedia({ imdbId: 'tt5555555', lang: 'pob' });
      expect(hits[0].releaseName).toBe('Movie.2024.1080p.NF.WEB-DL-NTb');
      store.pauseAndClose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rescues empty searches using any QA-OK archived language (preferring eng) as AI translation source', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-archive-any-'));
    const dbPath = path.join(tmpDir, 'index.db');
    const blobsDir = path.join(tmpDir, 'blobs');
    try {
      const store = new SubtitleArchiveStore({ dbPath, blobsDir, enabledInTest: true });
      store.recordSubtitle({
        imdbId: 'tt6666666',
        lang: 'spa',
        provider: 'osv3',
        canonicalUrl: 'https://subs5.strem.io/spa1',
        srt: '1\n00:00:01,000 --> 00:00:02,000\nHola\n',
        cueCount: 1,
        qaOk: true
      });
      store.recordSubtitle({
        imdbId: 'tt6666666',
        lang: 'eng',
        provider: 'osv3',
        canonicalUrl: 'https://subs5.strem.io/eng1',
        srt: '1\n00:00:01,000 --> 00:00:02,000\nHello\n',
        cueCount: 1,
        qaOk: true
      });
      const anyHits = store.findAnyByMedia({ imdbId: 'tt6666666', limit: 5 });
      expect(anyHits).toHaveLength(2);
      expect(anyHits[0].lang).toBe('eng');
      store.pauseAndClose();

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
      );
      vi.spyOn(subtitleArchive, 'findByMedia').mockReturnValue([]);
      vi.spyOn(subtitleArchive, 'findAnyByMedia').mockReturnValue(anyHits);

      const subs = await getStremioSubtitles(
        { type: 'movie', imdbId: 'tt6666666', languages: ['msa'] },
        {
          languages: ['msa'],
          providers: ['wyzie'],
          aiMode: 'fallback',
          aiProvider: 'gemini',
          dualSubtitles: false,
          dualSubtitlesNativeLang: 'eng',
          includeHearingImpaired: true,
          proxySubtitles: true
        },
        'https://rosettasubs.mwatney.com'
      );
      const aiTrack = subs.find((s) => s.url.includes('/translate/'));
      expect(aiTrack).toBeDefined();
      expect(aiTrack?.label).toContain('EN→MSA');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
