import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PersistentSubtitleCache } from '../src/cache';
import { SubtitleArchiveStore } from '../src/subtitleArchive';

describe('SubtitleArchiveStore (hybrid SQLite index + sha256 blobs)', () => {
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
});
