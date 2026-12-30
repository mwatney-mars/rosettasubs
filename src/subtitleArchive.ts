import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import Database from 'better-sqlite3';
import { shouldStartPaused } from './handoff';

const MAX_SRT_GUNZIP_BYTES = 10 * 1024 * 1024;
const DISK_CHECK_INTERVAL_MS = 60_000;
const DEFAULT_MAX_DISK_RATIO = 0.8;

export interface ArchiveSubtitleInput {
  imdbId: string;
  season?: number;
  episode?: number;
  lang: string;
  videoHash?: string;
  provider: string;
  canonicalUrl: string;
  releaseName?: string;
  srt: string;
  cueCount: number;
  qaOk: boolean;
}

export interface ArchivedSubtitleRecord {
  imdbId: string;
  season: number | null;
  episode: number | null;
  lang: string;
  videoHash: string | null;
  provider: string;
  canonicalUrl: string;
  releaseName: string | null;
  blobSha256: string;
  cueCount: number;
  createdAt: number;
}

export interface SubtitleArchiveStats {
  enabled: boolean;
  open: boolean;
  paused: boolean;
  blobs: number;
  entries: number;
  totalBlobBytes: number;
  diskRatio: number | null;
  skippedByDiskGuard: number;
  writeErrors: number;
  dbPath: string | null;
  blobsDir: string | null;
}

function parseMaxDiskRatio(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return DEFAULT_MAX_DISK_RATIO;
  return n;
}

export class SubtitleArchiveStore {
  private readonly dbPath: string | null;
  private readonly blobsDir: string | null;
  private readonly maxDiskRatio: number;
  private readonly enabledInTest: boolean;
  private db: Database.Database | null = null;
  private paused = shouldStartPaused();
  private skippedByDiskGuard = 0;
  private writeErrors = 0;
  private lastDiskCheckAt = 0;
  private cachedDiskRatio: number | null = null;

  constructor(options?: {
    dbPath?: string | null;
    blobsDir?: string | null;
    maxDiskRatio?: number;
    enabledInTest?: boolean;
  }) {
    this.enabledInTest = options?.enabledInTest ?? false;
    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    const disabled = isRenderEdge || (process.env.NODE_ENV === 'test' && !this.enabledInTest);

    if (options?.dbPath !== undefined) {
      this.dbPath = options.dbPath;
    } else if (disabled) {
      this.dbPath = null;
    } else {
      this.dbPath = process.env.SUBTITLE_ARCHIVE_DB || '/data/subtitles-index.db';
    }

    if (options?.blobsDir !== undefined) {
      this.blobsDir = options.blobsDir;
    } else if (disabled) {
      this.blobsDir = null;
    } else {
      this.blobsDir =
        process.env.SUBTITLE_ARCHIVE_BLOBS_DIR || '/data/cache/subtitles/blobs';
    }

    this.maxDiskRatio =
      options?.maxDiskRatio ?? parseMaxDiskRatio(process.env.SUBTITLE_ARCHIVE_MAX_DISK_RATIO);

    if (this.dbPath && this.blobsDir && !this.paused) {
      this.openDb();
    }
  }

  private openDb(): void {
    if (this.db || !this.dbPath || !this.blobsDir) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.mkdirSync(this.blobsDir, { recursive: true });
    const db = new Database(this.dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('cache_size = -16384');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS blobs (
        sha256 TEXT PRIMARY KEY,
        gz_bytes INTEGER NOT NULL,
        cue_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subtitles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        imdb_id TEXT NOT NULL,
        season_key INTEGER NOT NULL DEFAULT -1,
        episode_key INTEGER NOT NULL DEFAULT -1,
        lang TEXT NOT NULL,
        video_hash TEXT,
        provider TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        release_name TEXT,
        blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
        qa_ok INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        UNIQUE(canonical_url, season_key, episode_key)
      );
      CREATE INDEX IF NOT EXISTS idx_subtitles_lookup
        ON subtitles(imdb_id, season_key, episode_key, lang, qa_ok);
      CREATE INDEX IF NOT EXISTS idx_subtitles_blob
        ON subtitles(blob_sha256);
      CREATE TABLE IF NOT EXISTS archive_counters (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
      );
    `);
    const cols = db
      .prepare('PRAGMA table_info(subtitles)')
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'release_name')) {
      try {
        db.exec('ALTER TABLE subtitles ADD COLUMN release_name TEXT');
      } catch (err) {
        if (!String(err).includes('duplicate column')) throw err;
      }
    }
    const rows = db
      .prepare('SELECT key, value FROM archive_counters')
      .all() as Array<{ key: string; value: number }>;
    for (const row of rows) {
      if (!Number.isFinite(row.value) || row.value < 0) continue;
      if (row.key === 'skippedByDiskGuard') {
        this.skippedByDiskGuard = Math.max(this.skippedByDiskGuard, Math.floor(row.value));
      } else if (row.key === 'writeErrors') {
        this.writeErrors = Math.max(this.writeErrors, Math.floor(row.value));
      }
    }
    this.db = db;
  }

  private persistCounter(key: 'skippedByDiskGuard' | 'writeErrors', value: number): void {
    if (!this.db || this.paused) return;
    try {
      this.db
        .prepare(
          'INSERT INTO archive_counters (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = MAX(archive_counters.value, excluded.value)'
        )
        .run(key, value);
    } catch {
      // ignore counter write errors on read-only/full volume
    }
  }

  private getBlobPath(sha256: string): string {
    return path.join(this.blobsDir!, sha256.slice(0, 2), `${sha256}.srt.gz`);
  }

  private checkDiskRatio(): number | null {
    if (!this.blobsDir || typeof fs.statfsSync !== 'function') return null;
    const now = Date.now();
    if (now - this.lastDiskCheckAt < DISK_CHECK_INTERVAL_MS) {
      return this.cachedDiskRatio;
    }
    this.lastDiskCheckAt = now;
    try {
      const st = fs.statfsSync(this.blobsDir);
      const total = st.blocks * st.bsize;
      if (total <= 0) return null;
      const used = total - st.bavail * st.bsize;
      this.cachedDiskRatio = Math.round((used / total) * 10000) / 10000;
      return this.cachedDiskRatio;
    } catch {
      return null;
    }
  }

  public isDiskFull(): boolean {
    const ratio = this.checkDiskRatio();
    return ratio !== null && ratio >= this.maxDiskRatio;
  }

  public recordSubtitle(input: ArchiveSubtitleInput): { stored: boolean; deduplicated: boolean; sha256?: string } {
    if (this.paused || !this.dbPath || !this.blobsDir || !input.qaOk) {
      return { stored: false, deduplicated: false };
    }
    const cleanImdb = input.imdbId?.trim().toLowerCase();
    const cleanLang = input.lang?.trim().toLowerCase();
    const cleanUrl = input.canonicalUrl?.trim();
    if (!cleanImdb || !cleanLang || !cleanUrl || !input.srt?.trim()) {
      return { stored: false, deduplicated: false };
    }

    try {
      if (!this.db) this.openDb();
      const db = this.db!;
      const sha256 = crypto.createHash('sha256').update(input.srt, 'utf8').digest('hex');
      const blobPath = this.getBlobPath(sha256);
      const seasonKey = input.season !== undefined ? input.season : -1;
      const episodeKey = input.episode !== undefined ? input.episode : -1;
      const now = Date.now();

      const existingBlob = db
        .prepare('SELECT sha256, gz_bytes FROM blobs WHERE sha256 = ?')
        .get(sha256) as { sha256: string; gz_bytes: number } | undefined;

      let gzBytes = existingBlob?.gz_bytes ?? 0;
      let deduplicated = Boolean(existingBlob);

      if (!existingBlob || !fs.existsSync(blobPath)) {
        if (this.isDiskFull()) {
          this.skippedByDiskGuard++;
          this.persistCounter('skippedByDiskGuard', this.skippedByDiskGuard);
          return { stored: false, deduplicated: false };
        }
        const compressed = zlib.gzipSync(Buffer.from(input.srt, 'utf8'));
        gzBytes = compressed.byteLength;
        const dir = path.dirname(blobPath);
        fs.mkdirSync(dir, { recursive: true });
        const tmpPath = `${blobPath}.tmp.${process.pid}.${now}`;
        fs.writeFileSync(tmpPath, compressed);
        fs.renameSync(tmpPath, blobPath);
        deduplicated = false;
      }

      const tx = db.transaction(() => {
        db.prepare(
          'INSERT OR IGNORE INTO blobs (sha256, gz_bytes, cue_count, created_at) VALUES (?, ?, ?, ?)'
        ).run(sha256, gzBytes, input.cueCount, now);

        db.prepare(`
          INSERT INTO subtitles (
            imdb_id, season_key, episode_key, lang, video_hash,
            provider, canonical_url, release_name, blob_sha256, qa_ok, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
          ON CONFLICT(canonical_url, season_key, episode_key) DO UPDATE SET
            blob_sha256 = excluded.blob_sha256,
            video_hash = COALESCE(excluded.video_hash, subtitles.video_hash),
            release_name = COALESCE(excluded.release_name, subtitles.release_name),
            provider = excluded.provider,
            qa_ok = 1
        `).run(
          cleanImdb,
          seasonKey,
          episodeKey,
          cleanLang,
          input.videoHash?.trim().toLowerCase() || null,
          input.provider || 'other',
          cleanUrl,
          input.releaseName?.trim().slice(0, 160) || null,
          sha256,
          now
        );
      });
      tx();

      return { stored: true, deduplicated, sha256 };
    } catch {
      this.writeErrors++;
      this.persistCounter('writeErrors', this.writeErrors);
      return { stored: false, deduplicated: false };
    }
  }

  public findByMedia(params: {
    imdbId: string;
    season?: number;
    episode?: number;
    lang: string;
    limit?: number;
  }): ArchivedSubtitleRecord[] {
    if (!this.db) return [];
    const cleanImdb = params.imdbId?.trim().toLowerCase();
    const cleanLang = params.lang?.trim().toLowerCase();
    if (!cleanImdb || !cleanLang) return [];
    const seasonKey = params.season !== undefined ? params.season : -1;
    const episodeKey = params.episode !== undefined ? params.episode : -1;
    const limit = Math.max(1, Math.min(params.limit ?? 20, 100));

    const rows = this.db
      .prepare(
        `
        SELECT subtitles.imdb_id, subtitles.season_key, subtitles.episode_key, subtitles.lang, subtitles.video_hash,
               subtitles.provider, subtitles.canonical_url, subtitles.release_name, subtitles.blob_sha256, blobs.cue_count, subtitles.created_at
        FROM subtitles
        JOIN blobs ON blobs.sha256 = subtitles.blob_sha256
        WHERE subtitles.imdb_id = ? AND subtitles.season_key = ? AND subtitles.episode_key = ? AND subtitles.lang = ? AND subtitles.qa_ok = 1
        ORDER BY subtitles.created_at DESC
        LIMIT ?
        `
      )
      .all(cleanImdb, seasonKey, episodeKey, cleanLang, limit) as Array<{
      imdb_id: string;
      season_key: number;
      episode_key: number;
      lang: string;
      video_hash: string | null;
      provider: string;
      canonical_url: string;
      release_name: string | null;
      blob_sha256: string;
      cue_count: number;
      created_at: number;
    }>;

    return rows.map((r) => ({
      imdbId: r.imdb_id,
      season: r.season_key >= 0 ? r.season_key : null,
      episode: r.episode_key >= 0 ? r.episode_key : null,
      lang: r.lang,
      videoHash: r.video_hash,
      provider: r.provider,
      canonicalUrl: r.canonical_url,
      releaseName: r.release_name || null,
      blobSha256: r.blob_sha256,
      cueCount: r.cue_count,
      createdAt: r.created_at
    }));
  }

  public findAnyByMedia(params: {
    imdbId: string;
    season?: number;
    episode?: number;
    limit?: number;
  }): ArchivedSubtitleRecord[] {
    if (!this.db) return [];
    const cleanImdb = params.imdbId?.trim().toLowerCase();
    if (!cleanImdb) return [];
    const seasonKey = params.season !== undefined ? params.season : -1;
    const episodeKey = params.episode !== undefined ? params.episode : -1;
    const limit = Math.max(1, Math.min(params.limit ?? 10, 50));

    const rows = this.db
      .prepare(
        `
        SELECT subtitles.imdb_id, subtitles.season_key, subtitles.episode_key, subtitles.lang, subtitles.video_hash,
               subtitles.provider, subtitles.canonical_url, subtitles.release_name, subtitles.blob_sha256, blobs.cue_count, subtitles.created_at
        FROM subtitles
        JOIN blobs ON blobs.sha256 = subtitles.blob_sha256
        WHERE subtitles.imdb_id = ? AND subtitles.season_key = ? AND subtitles.episode_key = ? AND subtitles.qa_ok = 1
        ORDER BY CASE WHEN subtitles.lang = 'eng' THEN 0 ELSE 1 END, subtitles.created_at DESC
        LIMIT ?
        `
      )
      .all(cleanImdb, seasonKey, episodeKey, limit) as Array<{
      imdb_id: string;
      season_key: number;
      episode_key: number;
      lang: string;
      video_hash: string | null;
      provider: string;
      canonical_url: string;
      release_name: string | null;
      blob_sha256: string;
      cue_count: number;
      created_at: number;
    }>;

    return rows.map((r) => ({
      imdbId: r.imdb_id,
      season: r.season_key >= 0 ? r.season_key : null,
      episode: r.episode_key >= 0 ? r.episode_key : null,
      lang: r.lang,
      videoHash: r.video_hash,
      provider: r.provider,
      canonicalUrl: r.canonical_url,
      releaseName: r.release_name || null,
      blobSha256: r.blob_sha256,
      cueCount: r.cue_count,
      createdAt: r.created_at
    }));
  }

  public readBlob(sha256: string): string | undefined {
    if (!this.blobsDir || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
    try {
      const filePath = this.getBlobPath(sha256);
      if (!fs.existsSync(filePath)) return undefined;
      const compressed = fs.readFileSync(filePath);
      return zlib
        .gunzipSync(compressed, { maxOutputLength: MAX_SRT_GUNZIP_BYTES })
        .toString('utf8');
    } catch {
      return undefined;
    }
  }

  public pauseAndClose(): void {
    this.paused = true;
    if (!this.db) return;
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
      this.db.close();
    } catch {
      // ignore close errors during shutdown
    } finally {
      this.db = null;
    }
  }

  public resumeAndOpen(): void {
    this.paused = false;
    if (this.dbPath && this.blobsDir && !this.db) {
      this.openDb();
    }
  }

  public stats(): SubtitleArchiveStats {
    if (!this.db) {
      return {
        enabled: Boolean(this.dbPath && this.blobsDir),
        open: false,
        paused: this.paused,
        blobs: 0,
        entries: 0,
        totalBlobBytes: 0,
        diskRatio: this.cachedDiskRatio,
        skippedByDiskGuard: this.skippedByDiskGuard,
        writeErrors: this.writeErrors,
        dbPath: this.dbPath,
        blobsDir: this.blobsDir
      };
    }

    const blobRow = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(gz_bytes), 0) AS bytes FROM blobs')
      .get() as { cnt: number; bytes: number };
    const subRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM subtitles')
      .get() as { cnt: number };

    return {
      enabled: true,
      open: true,
      paused: this.paused,
      blobs: blobRow.cnt,
      entries: subRow.cnt,
      totalBlobBytes: blobRow.bytes,
      diskRatio: this.cachedDiskRatio,
      skippedByDiskGuard: this.skippedByDiskGuard,
      writeErrors: this.writeErrors,
      dbPath: this.dbPath,
      blobsDir: this.blobsDir
    };
  }
}

export const subtitleArchive = new SubtitleArchiveStore();
