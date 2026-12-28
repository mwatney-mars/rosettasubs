#!/usr/bin/env node
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import Database from 'better-sqlite3';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const limitIdx = process.argv.indexOf('--limit');
const maxShards = limitIdx >= 0 ? Number(process.argv[limitIdx + 1]) : Infinity;

const SEARCH_DIR = process.env.SEARCH_CACHE_DIR || '/data/cache/search';
const SUBS_DIR = process.env.SUBTITLE_CACHE_DIR || '/data/cache/subtitles';
const DB_PATH = process.env.SUBTITLE_ARCHIVE_DB || '/data/subtitles-index.db';
const BLOBS_DIR = process.env.SUBTITLE_ARCHIVE_BLOBS_DIR || path.join(SUBS_DIR, 'blobs');
const MAX_DISK_RATIO = Number(process.env.SUBTITLE_ARCHIVE_MAX_DISK_RATIO) || 0.8;
const MAX_SRT_GUNZIP = 10 * 1024 * 1024;
const BATCH_SIZE = 200;

function canonicalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase().includes('wyzie.')) {
      const m = u.pathname.match(/\/id\/([^/?#]+)/i);
      if (m) {
        const fmt = u.searchParams.get('format') || 'srt';
        const enc = u.searchParams.get('encoding') || 'UTF-8';
        const lang = u.searchParams.get('lang') || '';
        return `wyzie://id/${m[1]}?format=${fmt}&encoding=${enc}&lang=${lang}`;
      }
    }
  } catch {
    // non-URL scheme
  }
  return rawUrl;
}

function classifyProvider(rawUrl) {
  const lower = String(rawUrl || '').toLowerCase();
  if (lower.includes('wyzie.')) return 'wyzie';
  if (lower.includes('strem.io')) return 'osv3';
  if (lower.includes('subdl.com')) return 'subdl';
  if (lower.includes('opensubtitles.')) return 'opensubtitles';
  return 'other';
}

function parseSearchKeyMeta(key) {
  const parts = String(key || '').split(':');
  const prefix = parts[0];
  if (prefix === 'wyzie-raw' || prefix === 'raw') {
    return {
      imdbId: parts[2] || '',
      season: parts[3] ? Number(parts[3]) : undefined,
      episode: parts[4] ? Number(parts[4]) : undefined
    };
  }
  if (prefix === 'osv3-raw' || prefix === 'osv3-hash') {
    const hasEp = parts.length >= 5 && /^\d+$/.test(parts[3]) && /^\d+$/.test(parts[4]);
    return {
      imdbId: parts[2] || '',
      season: hasEp ? Number(parts[3]) : undefined,
      episode: hasEp ? Number(parts[4]) : undefined,
      videoHash: prefix === 'osv3-hash' ? parts[parts.length - 1] : undefined
    };
  }
  if (prefix === 'subdl-q' || prefix === 'subdl-shared') {
    return {
      imdbId: parts[2] || '',
      season: parts[3] ? Number(parts[3]) : undefined,
      episode: parts[4] ? Number(parts[4]) : undefined
    };
  }
  return null;
}

function legacySubPath(cacheKey) {
  const h = crypto.createHash('sha256').update(cacheKey).digest('hex');
  return path.join(SUBS_DIR, h.slice(0, 2), `${h}.srt.gz`);
}

function diskRatio(dir) {
  const st = fs.statfsSync(dir);
  const total = st.blocks * st.bsize;
  return total > 0 ? (total - st.bavail * st.bsize) / total : 0;
}

function main() {
  if (!fs.existsSync(SEARCH_DIR)) {
    console.error(`Search cache dir not found: ${SEARCH_DIR}`);
    process.exit(1);
  }
  fs.mkdirSync(BLOBS_DIR, { recursive: true });
  const db = dryRun ? null : new Database(DB_PATH);
  if (db) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 10000');
  }

  const insertBlob = db?.prepare(
    'INSERT OR IGNORE INTO blobs (sha256, gz_bytes, cue_count, created_at) VALUES (?, ?, ?, ?)'
  );
  const insertSub = db?.prepare(`
    INSERT INTO subtitles (
      imdb_id, season_key, episode_key, lang, video_hash,
      provider, canonical_url, blob_sha256, qa_ok, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(canonical_url, season_key, episode_key) DO NOTHING
  `);

  const seenLegacy = new Set();
  let scannedShards = 0;
  let matched = 0;
  let stored = 0;
  let deduped = 0;
  let batch = [];

  const flushBatch = () => {
    if (!db || batch.length === 0) return;
    const tx = db.transaction((rows) => {
      for (const r of rows) {
        insertBlob.run(r.sha256, r.gzBytes, 0, r.now);
        const info = insertSub.run(
          r.imdbId,
          r.seasonKey,
          r.episodeKey,
          r.lang,
          r.videoHash,
          r.provider,
          r.canonUrl,
          r.sha256,
          r.now
        );
        if (info.changes > 0) stored++;
      }
    });
    tx(batch);
    batch = [];
  };

  for (const shard of fs.readdirSync(SEARCH_DIR, { withFileTypes: true })) {
    if (!shard.isDirectory()) continue;
    const shardDir = path.join(SEARCH_DIR, shard.name);
    for (const entry of fs.readdirSync(shardDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json.gz')) continue;
      if (scannedShards >= maxShards) {
        flushBatch();
        console.log({ dryRun, scannedShards, matched, stored, deduped });
        db?.close();
        return;
      }
      scannedShards++;
      if (scannedShards % 5000 === 0) {
        flushBatch();
        const ratio = diskRatio(BLOBS_DIR);
        console.log(`[backfill] shards=${scannedShards} matched=${matched} stored=${stored} deduped=${deduped} disk=${(ratio * 100).toFixed(1)}%`);
        if (ratio >= MAX_DISK_RATIO) {
          console.log('[backfill] reached max disk ratio guardrail, stopping');
          db?.close();
          return;
        }
      }

      let rec;
      try {
        rec = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(shardDir, entry.name))).toString('utf8'));
      } catch {
        continue;
      }
      if (!rec?.key || !Array.isArray(rec.value) || rec.value.length === 0) continue;
      const meta = parseSearchKeyMeta(rec.key);
      if (!meta?.imdbId || !/^tt\d+$/i.test(meta.imdbId)) continue;

      const seasonKey = Number.isFinite(meta.season) ? meta.season : -1;
      const episodeKey = Number.isFinite(meta.episode) ? meta.episode : -1;
      const sePart = seasonKey >= 0 ? seasonKey : '';
      const epPart = episodeKey >= 0 ? episodeKey : '';

      for (const item of rec.value) {
        const rawUrl = String(item?.downloadUrl || item?.url || '');
        const lang = String(item?.lang || item?.language || '').trim().toLowerCase().slice(0, 8);
        if (!rawUrl || !lang || rawUrl.startsWith('os://') || rawUrl.startsWith('archive://')) continue;
        const canonUrl = canonicalUrl(rawUrl);
        const cacheKey = `sub:${canonUrl}:${sePart}:${epPart}`;
        if (seenLegacy.has(cacheKey)) continue;
        seenLegacy.add(cacheKey);

        const subFile = legacySubPath(cacheKey);
        if (!fs.existsSync(subFile)) continue;
        matched++;
        if (dryRun) continue;

        let gz;
        let srt;
        try {
          gz = fs.readFileSync(subFile);
          srt = zlib.gunzipSync(gz, { maxOutputLength: MAX_SRT_GUNZIP }).toString('utf8');
          if (!srt.trim()) continue;
        } catch {
          continue;
        }

        const sha256 = crypto.createHash('sha256').update(srt, 'utf8').digest('hex');
        const blobFile = path.join(BLOBS_DIR, sha256.slice(0, 2), `${sha256}.srt.gz`);
        if (fs.existsSync(blobFile)) {
          deduped++;
        } else {
          fs.mkdirSync(path.dirname(blobFile), { recursive: true });
          const tmp = `${blobFile}.tmp.${process.pid}`;
          fs.writeFileSync(tmp, gz);
          fs.renameSync(tmp, blobFile);
        }

        batch.push({
          imdbId: meta.imdbId.toLowerCase(),
          seasonKey,
          episodeKey,
          lang,
          videoHash: meta.videoHash || null,
          provider: classifyProvider(rawUrl),
          canonUrl,
          sha256,
          gzBytes: gz.byteLength,
          now: Date.now()
        });
        if (batch.length >= BATCH_SIZE) flushBatch();
      }
    }
  }

  flushBatch();
  console.log('[backfill] DONE', { dryRun, scannedShards, matched, stored, deduped });
  db?.close();
}

main();
