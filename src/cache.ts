import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface CacheStats {
  size: number;
  hits: number;
  misses: number;
  maxEntries: number;
  diskFiles?: number;
  diskBytes?: number;
}

export class TTLCache<T> {
  protected store = new Map<string, CacheEntry<T>>();
  protected hits = 0;
  protected misses = 0;

  constructor(
    protected readonly defaultTtlMs: number = 15 * 60 * 1000,
    protected readonly maxEntries: number = 1000
  ) {}

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses++;
      return undefined;
    }

    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number = this.defaultTtlMs): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs
    });
  }

  clear(): void {
    this.store.clear();
    this.hits = 0;
    this.misses = 0;
  }

  entries(): Array<[string, T]> {
    const now = Date.now();
    const result: Array<[string, T]> = [];
    for (const [k, entry] of this.store.entries()) {
      if (entry.expiresAt > now) {
        result.push([k, entry.value]);
      }
    }
    return result;
  }

  stats(): CacheStats {
    return {
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      maxEntries: this.maxEntries
    };
  }
}

const MAX_INDEX_GUNZIP_BYTES = 16 * 1024 * 1024;
const MAX_SEARCH_INDEX_GUNZIP_BYTES = 384 * 1024 * 1024;
const MAX_SRT_GUNZIP_BYTES = 10 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 30_000;
const MAX_LOADED_RAW_ITEMS = 60;

function writeTempFileExclusive(targetFile: string, seq: number, data: Buffer): string {
  const tmpFile = `${targetFile}.${process.pid}.${seq}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpFile, data, { flag: 'wx', mode: 0o600 });
  return tmpFile;
}

export class PersistentSubtitleCache extends TTLCache<string> {
  private readonly diskDir: string | null;
  private readonly indexFile: string | null;
  private readonly diskTtlMs: number;
  private diskFiles = 0;
  private diskBytes = 0;
  private indexDirty = false;
  private writeSeq = 0;
  private generation = 0;
  private readonly pendingWrites = new Map<string, number>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    ramTtlMs: number = 24 * 60 * 60 * 1000,
    ramMaxEntries: number = 2000,
    diskDir?: string | null,
    diskTtlMs: number = 30 * 24 * 60 * 60 * 1000
  ) {
    super(ramTtlMs, ramMaxEntries);
    this.diskTtlMs = diskTtlMs;

    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    if (diskDir !== undefined) {
      this.diskDir = diskDir;
    } else if (process.env.NODE_ENV === 'test' || isRenderEdge) {
      this.diskDir = null;
    } else {
      this.diskDir = process.env.SUBTITLE_CACHE_DIR || '/data/cache/subtitles';
    }

    this.indexFile = this.diskDir ? path.join(this.diskDir, 'ram-index.json.gz') : null;

    if (this.diskDir) {
      this.initDiskDirectory();
      this.loadRamFromDisk();
      if (process.env.NODE_ENV !== 'test') {
        this.flushTimer = setInterval(() => this.flushToDisk(false), FLUSH_INTERVAL_MS);
        this.flushTimer.unref();
      }
    }
  }

  private initDiskDirectory(): void {
    if (!this.diskDir) return;
    try {
      fs.mkdirSync(this.diskDir, { recursive: true });
      let files = 0;
      let bytes = 0;
      const now = Date.now();
      const shards = fs.readdirSync(this.diskDir, { withFileTypes: true });
      for (const shard of shards) {
        if (!shard.isDirectory()) continue;
        const shardPath = path.join(this.diskDir, shard.name);
        const entries = fs.readdirSync(shardPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.srt.gz')) continue;
          const fullPath = path.join(shardPath, entry.name);
          try {
            const st = fs.statSync(fullPath);
            if (now - st.mtimeMs > this.diskTtlMs) {
              fs.unlinkSync(fullPath);
            } else {
              files++;
              bytes += st.size;
            }
          } catch {
            // ignore race condition
          }
        }
      }
      this.diskFiles = files;
      this.diskBytes = bytes;
    } catch {
      // ignore disk init errors if volume is read-only
    }
  }

  private loadRamFromDisk(): void {
    if (!this.indexFile || this.maxEntries <= 0) return;
    try {
      if (!fs.existsSync(this.indexFile)) return;
      const gz = fs.readFileSync(this.indexFile);
      const raw = zlib.gunzipSync(gz, { maxOutputLength: MAX_INDEX_GUNZIP_BYTES }).toString('utf8');
      const data = JSON.parse(raw) as {
        hits?: number;
        misses?: number;
        entries?: Array<{ key?: unknown; expiresAt?: unknown }>;
      };
      if (typeof data.hits === 'number' && Number.isFinite(data.hits) && data.hits >= 0) {
        this.hits = data.hits;
      }
      if (typeof data.misses === 'number' && Number.isFinite(data.misses) && data.misses >= 0) {
        this.misses = data.misses;
      }
      if (!Array.isArray(data.entries)) return;

      const now = Date.now();
      for (const item of data.entries.slice(-this.maxEntries)) {
        if (
          !item ||
          typeof item.key !== 'string' ||
          item.key.length === 0 ||
          typeof item.expiresAt !== 'number' ||
          !Number.isFinite(item.expiresAt) ||
          item.expiresAt <= now
        ) {
          continue;
        }
        const value = this.readSubtitleFileSync(item.key, now);
        if (value) {
          if (this.store.has(item.key)) {
            this.store.delete(item.key);
          } else if (this.store.size >= this.maxEntries) {
            const oldestKey = this.store.keys().next().value;
            if (oldestKey !== undefined) this.store.delete(oldestKey);
          }
          this.store.set(item.key, { value, expiresAt: item.expiresAt });
        }
      }
    } catch {
      // ignore corrupt index file
    }
  }

  private getFilePath(key: string): { dir: string; file: string } | null {
    if (!this.diskDir) return null;
    const hash = crypto.createHash('sha256').update(key).digest('hex');
    const shard = hash.slice(0, 2);
    const dir = path.join(this.diskDir, shard);
    return { dir, file: path.join(dir, `${hash}.srt.gz`) };
  }

  private readSubtitleFileSync(key: string, now: number): string | undefined {
    const loc = this.getFilePath(key);
    if (!loc) return undefined;
    try {
      if (!fs.existsSync(loc.file)) return undefined;
      const st = fs.statSync(loc.file);
      if (now - st.mtimeMs <= this.diskTtlMs) {
        const compressed = fs.readFileSync(loc.file);
        return zlib.gunzipSync(compressed, { maxOutputLength: MAX_SRT_GUNZIP_BYTES }).toString('utf8');
      }
      fs.unlinkSync(loc.file);
      this.diskFiles = Math.max(0, this.diskFiles - 1);
      this.diskBytes = Math.max(0, this.diskBytes - st.size);
    } catch {
      // fall through to miss
    }
    return undefined;
  }

  private writeSubtitleFileSync(key: string, value: string): void {
    const loc = this.getFilePath(key);
    if (!loc || !value) return;
    try {
      fs.mkdirSync(loc.dir, { recursive: true });
      let prevSize = 0;
      const existed = fs.existsSync(loc.file);
      if (existed) {
        try {
          prevSize = fs.statSync(loc.file).size;
        } catch {
          prevSize = 0;
        }
      }
      const gz = zlib.gzipSync(Buffer.from(value, 'utf8'), { level: 1 });
      const tmpFile = writeTempFileExclusive(loc.file, ++this.writeSeq, gz);
      fs.renameSync(tmpFile, loc.file);
      if (!existed) {
        this.diskFiles++;
      }
      this.diskBytes = Math.max(0, this.diskBytes - prevSize + gz.length);
    } catch {
      // ignore disk write error
    }
  }

  override get(key: string): string | undefined {
    const now = Date.now();
    const entry = this.store.get(key);
    if (entry) {
      if (now <= entry.expiresAt) {
        this.store.delete(key);
        this.store.set(key, entry);
        this.hits++;
        this.indexDirty = true;
        return entry.value;
      }
      this.store.delete(key);
      this.indexDirty = true;
    }

    const diskValue = this.readSubtitleFileSync(key, now);
    if (diskValue !== undefined) {
      super.set(key, diskValue, this.defaultTtlMs);
      this.hits++;
      this.indexDirty = true;
      return diskValue;
    }

    this.misses++;
    this.indexDirty = true;
    return undefined;
  }

  override set(key: string, value: string, ttlMs: number = this.defaultTtlMs): void {
    super.set(key, value, ttlMs);
    this.indexDirty = true;

    const loc = this.getFilePath(key);
    if (!loc || !value) return;

    if (process.env.NODE_ENV === 'test') {
      this.writeSubtitleFileSync(key, value);
      this.flushToDisk();
      return;
    }

    const seq = ++this.writeSeq;
    const gen = this.generation;
    this.pendingWrites.set(key, seq);

    zlib.gzip(Buffer.from(value, 'utf8'), { level: 1 }, (gzErr, gz) => {
      if (gzErr || !gz || gen !== this.generation || this.pendingWrites.get(key) !== seq) {
        return;
      }
      void (async () => {
        const tmpFile = `${loc.file}.${process.pid}.${seq}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
          await fs.promises.mkdir(loc.dir, { recursive: true });
          if (gen !== this.generation || this.pendingWrites.get(key) !== seq) return;
          let prevSize = 0;
          let existed = false;
          try {
            const st = await fs.promises.stat(loc.file);
            prevSize = st.size;
            existed = true;
          } catch {
            prevSize = 0;
          }
          await fs.promises.writeFile(tmpFile, gz, { flag: 'wx', mode: 0o600 });
          if (gen !== this.generation || this.pendingWrites.get(key) !== seq) {
            await fs.promises.unlink(tmpFile).catch(() => {});
            return;
          }
          await fs.promises.rename(tmpFile, loc.file);
          if (gen === this.generation && this.pendingWrites.get(key) === seq) {
            this.pendingWrites.delete(key);
          }
          if (!existed) {
            this.diskFiles++;
          }
          this.diskBytes = Math.max(0, this.diskBytes - prevSize + gz.length);
        } catch {
          await fs.promises.unlink(tmpFile).catch(() => {});
        }
      })();
    });
  }

  public flushToDisk(syncPending: boolean = true): void {
    if (!this.indexFile || (!this.indexDirty && (!syncPending || this.pendingWrites.size === 0))) {
      return;
    }
    try {
      const now = Date.now();
      if (syncPending && this.pendingWrites.size > 0) {
        const pendingKeys = Array.from(this.pendingWrites.keys());
        this.pendingWrites.clear();
        for (const pendingKey of pendingKeys) {
          const entry = this.store.get(pendingKey);
          if (entry && entry.expiresAt > now) {
            this.writeSubtitleFileSync(pendingKey, entry.value);
          }
        }
      }

      fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
      const validEntries: Array<{ key: string; expiresAt: number }> = [];
      for (const [k, entry] of this.store.entries()) {
        if (entry.expiresAt > now) {
          validEntries.push({ key: k, expiresAt: entry.expiresAt });
        }
      }

      const payload = JSON.stringify({
        hits: this.hits,
        misses: this.misses,
        entries: validEntries.slice(-this.maxEntries)
      });
      const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 1 });
      const tmpFile = writeTempFileExclusive(this.indexFile, ++this.writeSeq, gz);
      fs.renameSync(tmpFile, this.indexFile);
      this.indexDirty = false;
    } catch {
      // ignore index write error
    }
  }

  public dispose(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  override clear(): void {
    super.clear();
    this.generation++;
    this.pendingWrites.clear();
    this.indexDirty = false;
    if (!this.diskDir) return;
    try {
      fs.rmSync(this.diskDir, { recursive: true, force: true });
      fs.mkdirSync(this.diskDir, { recursive: true });
      this.diskFiles = 0;
      this.diskBytes = 0;
    } catch {
      // ignore
    }
  }

  override stats(): CacheStats {
    return {
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      maxEntries: this.maxEntries,
      diskFiles: this.diskFiles,
      diskBytes: this.diskBytes
    };
  }
}

export class PersistentSearchCache extends TTLCache<unknown> {
  private readonly persistFile: string | null;
  private dirty = false;
  private stateVersion = 0;
  private writeSeq = 0;
  private flushingAsync = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(defaultTtlMs: number, maxEntries: number, persistFile?: string | null) {
    super(defaultTtlMs, maxEntries);
    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    if (persistFile !== undefined) {
      this.persistFile = persistFile;
    } else if (process.env.NODE_ENV === 'test' || isRenderEdge) {
      this.persistFile = null;
    } else {
      this.persistFile = process.env.SEARCH_CACHE_FILE || '/data/cache/search-cache.json.gz';
    }

    if (this.persistFile) {
      this.loadFromDisk();
      if (process.env.NODE_ENV !== 'test') {
        this.flushTimer = setInterval(() => this.flushToDisk(false), FLUSH_INTERVAL_MS);
        this.flushTimer.unref();
      }
    }
  }

  override get(key: string): unknown {
    const val = super.get(key);
    this.dirty = true;
    this.stateVersion++;
    return val;
  }

  override set(key: string, value: unknown, ttlMs: number = this.defaultTtlMs): void {
    super.set(key, value, ttlMs);
    this.dirty = true;
    this.stateVersion++;
  }

  override clear(): void {
    super.clear();
    this.dirty = false;
    this.stateVersion++;
  }

  public dispose(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private loadFromDisk(): void {
    if (!this.persistFile || this.maxEntries <= 0) return;
    try {
      if (!fs.existsSync(this.persistFile)) return;
      const gz = fs.readFileSync(this.persistFile);
      const raw = zlib
        .gunzipSync(gz, { maxOutputLength: MAX_SEARCH_INDEX_GUNZIP_BYTES })
        .toString('utf8');
      const data = JSON.parse(raw) as {
        hits?: number;
        misses?: number;
        entries?: Array<[string, CacheEntry<unknown>]>;
      };
      if (typeof data.hits === 'number' && Number.isFinite(data.hits) && data.hits >= 0) {
        this.hits = data.hits;
      }
      if (typeof data.misses === 'number' && Number.isFinite(data.misses) && data.misses >= 0) {
        this.misses = data.misses;
      }
      if (!Array.isArray(data.entries)) return;

      const now = Date.now();
      for (const [k, entry] of data.entries.slice(-this.maxEntries)) {
        if (typeof k !== 'string' || !k || (k.startsWith('wyzie-raw:') && k.endsWith(':all'))) {
          continue;
        }
        if (
          !entry ||
          typeof entry.expiresAt !== 'number' ||
          !Number.isFinite(entry.expiresAt) ||
          entry.expiresAt <= now
        ) {
          continue;
        }
        const value =
          k.startsWith('raw:') && Array.isArray(entry.value) && entry.value.length > MAX_LOADED_RAW_ITEMS
            ? entry.value.slice(0, MAX_LOADED_RAW_ITEMS)
            : entry.value;
        this.store.set(k, { value, expiresAt: entry.expiresAt });
      }
    } catch {
      // ignore corrupt cache file
    }
  }

  private buildFlushPayload(): Buffer {
    const now = Date.now();
    const validEntries: Array<[string, CacheEntry<unknown>]> = [];
    for (const [k, v] of this.store.entries()) {
      if (v.expiresAt > now) {
        validEntries.push([k, v]);
      }
    }
    const payload = JSON.stringify({
      hits: this.hits,
      misses: this.misses,
      entries: validEntries.slice(-this.maxEntries)
    });
    return Buffer.from(payload, 'utf8');
  }

  public flushToDisk(sync: boolean = true): void {
    if (!this.persistFile || !this.dirty) return;
    const persistFile = this.persistFile;
    if (!sync && this.flushingAsync) return;

    const version = this.stateVersion;
    try {
      const payloadBuf = this.buildFlushPayload();
      if (sync) {
        fs.mkdirSync(path.dirname(persistFile), { recursive: true });
        const gz = zlib.gzipSync(payloadBuf, { level: 1 });
        const tmp = writeTempFileExclusive(persistFile, ++this.writeSeq, gz);
        fs.renameSync(tmp, persistFile);
        if (this.stateVersion === version) {
          this.dirty = false;
        }
        return;
      }

      this.flushingAsync = true;
      const seq = ++this.writeSeq;
      zlib.gzip(payloadBuf, { level: 1 }, (gzErr, gz) => {
        if (gzErr || !gz || seq !== this.writeSeq) {
          this.flushingAsync = false;
          return;
        }
        void (async () => {
          const tmp = `${persistFile}.${process.pid}.${seq}.${crypto.randomBytes(4).toString('hex')}.tmp`;
          try {
            await fs.promises.mkdir(path.dirname(persistFile), { recursive: true });
            if (seq !== this.writeSeq) return;
            await fs.promises.writeFile(tmp, gz, { flag: 'wx', mode: 0o600 });
            if (seq !== this.writeSeq) {
              await fs.promises.unlink(tmp).catch(() => {});
              return;
            }
            await fs.promises.rename(tmp, persistFile);
            if (this.stateVersion === version && seq === this.writeSeq) {
              this.dirty = false;
            }
          } catch {
            await fs.promises.unlink(tmp).catch(() => {});
          } finally {
            this.flushingAsync = false;
          }
        })();
      });
    } catch {
      this.flushingAsync = false;
    }
  }
}

const defaultTtl = Number(process.env.CACHE_TTL_MS) || 12 * 60 * 60 * 1000;
const searchCacheMax = Number(process.env.SEARCH_CACHE_MAX) || 25000;
const subtitleCacheMax = Number(process.env.SUBTITLE_CACHE_MAX) || 6000;
export const searchCache = new PersistentSearchCache(defaultTtl, searchCacheMax);
export const subtitleContentCache = new PersistentSubtitleCache(
  24 * 60 * 60 * 1000,
  subtitleCacheMax
);
export const deadUrlCache = new TTLCache<boolean>(6 * 60 * 60 * 1000, 10000);
