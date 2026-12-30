import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { StringDecoder } from 'string_decoder';
import { shouldStartPaused } from './handoff';
import {
  DiskShardStore,
  makeTempFilePath,
  scanAndSweepShardDirectory,
  writeTempFileExclusive
} from './diskShardStore';

export const SEARCH_COLD_TTL_MS =
  Number(process.env.SEARCH_COLD_TTL_MS) || 7 * 24 * 60 * 60 * 1000;

function parseSubtitleColdTtlMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 30 * 24 * 60 * 60 * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 30 * 24 * 60 * 60 * 1000;
  return Math.floor(n);
}

export const SUBTITLE_COLD_TTL_MS = parseSubtitleColdTtlMs(process.env.SUBTITLE_COLD_TTL_MS);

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

  delete(key: string): boolean {
    return this.store.delete(key);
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

  forEachEntry(cb: (key: string, value: T) => boolean | void): void {
    const now = Date.now();
    for (const [k, entry] of this.store.entries()) {
      if (entry.expiresAt > now && cb(k, entry.value) === false) {
        return;
      }
    }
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
const SYNC_SEARCH_INDEX_MAX_GZ_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_INDEX_STREAM_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SEARCH_INDEX_LINE_CHARS = 16 * 1024 * 1024;
const MAX_SRT_GUNZIP_BYTES = 10 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 30_000;
const MAX_LOADED_RAW_ITEMS = 60;
const NDJSON_BATCH_SIZE = 200;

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
  private persistPaused = shouldStartPaused();

  constructor(
    ramTtlMs: number = 24 * 60 * 60 * 1000,
    ramMaxEntries: number = 2000,
    diskDir?: string | null,
    diskTtlMs: number = SUBTITLE_COLD_TTL_MS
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
    if (!this.diskDir || this.diskTtlMs <= 0) return;
    const scanned = scanAndSweepShardDirectory(this.diskDir, '.srt.gz', this.diskTtlMs);
    this.diskFiles = scanned.files;
    this.diskBytes = scanned.bytes;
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

      const rawPreload = process.env.SUBTITLE_BOOT_PRELOAD_MAX;
      let bootPreloadMax: number;
      if (rawPreload !== undefined && rawPreload.trim() !== '') {
        const parsed = Number(rawPreload);
        bootPreloadMax = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
      } else {
        bootPreloadMax = this.diskTtlMs <= 0 ? 0 : this.maxEntries;
      }
      if (bootPreloadMax <= 0) return;

      const preloadLimit = Math.min(this.maxEntries, bootPreloadMax);
      const now = Date.now();
      for (const item of data.entries.slice(-preloadLimit)) {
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
      if (this.diskTtlMs <= 0 || now - st.mtimeMs <= this.diskTtlMs) {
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

  public pausePersistence(): void {
    this.persistPaused = true;
  }

  private reloadCountersFromDisk(): void {
    if (!this.indexFile) return;
    try {
      if (!fs.existsSync(this.indexFile)) return;
      const gz = fs.readFileSync(this.indexFile);
      const raw = zlib.gunzipSync(gz, { maxOutputLength: MAX_INDEX_GUNZIP_BYTES }).toString('utf8');
      const data = JSON.parse(raw) as { hits?: unknown; misses?: unknown };
      if (typeof data.hits === 'number' && Number.isFinite(data.hits) && data.hits >= 0) {
        this.hits = Math.max(this.hits, data.hits);
      }
      if (typeof data.misses === 'number' && Number.isFinite(data.misses) && data.misses >= 0) {
        this.misses = Math.max(this.misses, data.misses);
      }
    } catch {
      // ignore corrupt index file
    }
  }

  public resumePersistence(reloadCounters: boolean = false): void {
    if (reloadCounters) {
      this.reloadCountersFromDisk();
    }
    this.persistPaused = false;
  }

  public flushToDisk(syncPending: boolean = true): void {
    if (this.persistPaused || !this.indexFile || (!this.indexDirty && (!syncPending || this.pendingWrites.size === 0))) {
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
  private readonly coldStore: DiskShardStore<unknown> | null;
  private readonly diskTtlMs: number;
  private dirty = false;
  private stateVersion = 0;
  private writeSeq = 0;
  private flushingAsync = false;
  private loadingAsync = false;
  private loadGeneration = 0;
  private countersReloadedOnPromote = false;
  private loadAbort: (() => void) | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private persistPaused = shouldStartPaused();

  constructor(
    defaultTtlMs: number,
    maxEntries: number,
    persistFile?: string | null,
    diskDir?: string | null,
    diskTtlMs: number = SEARCH_COLD_TTL_MS
  ) {
    super(defaultTtlMs, maxEntries);
    this.diskTtlMs = diskTtlMs;
    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    if (persistFile !== undefined) {
      this.persistFile = persistFile;
    } else if (process.env.NODE_ENV === 'test' || isRenderEdge) {
      this.persistFile = null;
    } else {
      this.persistFile = process.env.SEARCH_CACHE_FILE || '/data/cache/search-cache.json.gz';
    }

    let resolvedDiskDir: string | null;
    if (diskDir !== undefined) {
      resolvedDiskDir = diskDir;
    } else if (persistFile !== undefined || process.env.NODE_ENV === 'test' || isRenderEdge) {
      resolvedDiskDir = null;
    } else {
      resolvedDiskDir = process.env.SEARCH_CACHE_DIR || '/data/cache/search';
    }
    this.coldStore = resolvedDiskDir ? new DiskShardStore<unknown>(resolvedDiskDir, diskTtlMs) : null;

    if (this.persistFile) {
      this.loadFromDisk();
      if (process.env.NODE_ENV !== 'test') {
        this.flushTimer = setInterval(() => this.flushToDisk(false), FLUSH_INTERVAL_MS);
        this.flushTimer.unref();
      }
    }
  }

  private promoteColdHit(key: string, value: unknown, coldExpiresAt: number, now: number): void {
    if (this.maxEntries <= 0) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictOldestRamEntry(now);
    }
    this.store.set(key, {
      value,
      expiresAt: Math.min(coldExpiresAt, now + this.defaultTtlMs)
    });
  }

  private isTokenlessColdEligibleKey(key: string): boolean {
    return (
      key.startsWith('osv3-raw:') ||
      key.startsWith('osv3-hash:') ||
      key.startsWith('wyzie-raw:') ||
      key.startsWith('subdl-shared:') ||
      key.startsWith('subdl-q:')
    );
  }

  private evictOldestRamEntry(now: number): void {
    const oldestKey = this.store.keys().next().value;
    if (oldestKey === undefined) return;
    const oldestEntry = this.store.get(oldestKey);
    this.store.delete(oldestKey);
    if (
      this.coldStore &&
      oldestEntry &&
      oldestEntry.expiresAt > now &&
      this.isTokenlessColdEligibleKey(oldestKey) &&
      !this.coldStore.hasFileOrPending(oldestKey)
    ) {
      this.coldStore.writeEntry(
        oldestKey,
        oldestEntry.value,
        oldestEntry.expiresAt,
        process.env.NODE_ENV === 'test'
      );
    }
  }

  override get(key: string): unknown {
    const now = Date.now();
    const entry = this.store.get(key);
    if (entry) {
      if (now <= entry.expiresAt) {
        this.store.delete(key);
        this.store.set(key, entry);
        this.hits++;
        return entry.value;
      }
      this.store.delete(key);
    }

    if (this.coldStore) {
      const coldHit = this.coldStore.readEntrySync(key, now);
      if (coldHit !== undefined) {
        this.promoteColdHit(key, coldHit.value, coldHit.expiresAt, now);
        this.hits++;
        this.dirty = true;
        this.stateVersion++;
        return coldHit.value;
      }
    }

    this.misses++;
    return undefined;
  }

  override set(
    key: string,
    value: unknown,
    ttlMs: number = this.defaultTtlMs,
    diskTtlMs?: number
  ): void {
    const now = Date.now();
    if (!this.store.has(key) && this.store.size >= this.maxEntries && this.maxEntries > 0) {
      this.evictOldestRamEntry(now);
    }
    super.set(key, value, ttlMs);
    if (this.coldStore && diskTtlMs !== 0) {
      const effectiveColdTtl =
        diskTtlMs !== undefined ? Math.min(diskTtlMs, this.diskTtlMs) : Math.min(ttlMs, this.diskTtlMs);
      if (effectiveColdTtl > 0) {
        this.coldStore.writeEntry(
          key,
          value,
          now + effectiveColdTtl,
          process.env.NODE_ENV === 'test'
        );
      }
    }
    this.dirty = true;
    this.stateVersion++;
  }

  override clear(): void {
    this.loadAbort?.();
    super.clear();
    this.coldStore?.clear();
    this.dirty = false;
    this.stateVersion++;
  }

  override stats(): CacheStats {
    return {
      ...super.stats(),
      ...(this.coldStore ? this.coldStore.stats() : {})
    };
  }

  public dispose(): void {
    this.loadAbort?.();
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private applyLoadedCounters(hits?: unknown, misses?: unknown, additive: boolean = false): void {
    if (typeof hits === 'number' && Number.isFinite(hits) && hits >= 0) {
      this.hits = additive ? this.hits + hits : hits;
    }
    if (typeof misses === 'number' && Number.isFinite(misses) && misses >= 0) {
      this.misses = additive ? this.misses + misses : misses;
    }
  }

  private insertLoadedEntry(
    k: unknown,
    entry: unknown,
    now: number,
    preferExisting: boolean = false
  ): void {
    if (typeof k !== 'string' || !k) {
      return;
    }
    if (preferExisting && (this.store.has(k) || this.store.size >= this.maxEntries)) {
      return;
    }
    const candidate = entry as CacheEntry<unknown> | undefined;
    if (
      !candidate ||
      typeof candidate.expiresAt !== 'number' ||
      !Number.isFinite(candidate.expiresAt) ||
      candidate.expiresAt <= now
    ) {
      return;
    }
    const value =
      k.startsWith('raw:') &&
      Array.isArray(candidate.value) &&
      candidate.value.length > MAX_LOADED_RAW_ITEMS
        ? candidate.value.slice(0, MAX_LOADED_RAW_ITEMS)
        : candidate.value;

    if (this.store.has(k)) {
      this.store.delete(k);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(k, { value, expiresAt: candidate.expiresAt });
  }

  private parseNdjsonEntry(
    rawLine: string,
    isFirstLine: boolean,
    now: number
  ):
    | { kind: 'header'; v?: unknown; hits?: unknown; misses?: unknown }
    | { kind: 'entry'; key: string; entry: CacheEntry<unknown> }
    | null {
    const line = rawLine.trim();
    if (!line) return null;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isFirstLine && parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
        const hdr = parsed as { v?: unknown; hits?: unknown; misses?: unknown };
        return { kind: 'header', v: hdr.v, hits: hdr.hits, misses: hdr.misses };
      }
      if (Array.isArray(parsed) && parsed.length >= 2) {
        const k = parsed[0];
        const candidate = parsed[1] as CacheEntry<unknown> | undefined;
        if (
          typeof k === 'string' &&
          k &&
          candidate &&
          typeof candidate.expiresAt === 'number' &&
          Number.isFinite(candidate.expiresAt) &&
          candidate.expiresAt > now
        ) {
          const value =
            k.startsWith('raw:') &&
            Array.isArray(candidate.value) &&
            candidate.value.length > MAX_LOADED_RAW_ITEMS
              ? candidate.value.slice(0, MAX_LOADED_RAW_ITEMS)
              : candidate.value;
          return { kind: 'entry', key: k, entry: { value, expiresAt: candidate.expiresAt } };
        }
      }
    } catch {
      // skip malformed NDJSON line
    }
    return null;
  }

  private loadNdjsonFromBuffer(buf: Buffer, now: number): void {
    let start = 0;
    let firstLine = true;
    while (start < buf.length) {
      let end = buf.indexOf(0x0a, start);
      if (end === -1) end = buf.length;
      if (end > start) {
        if (end - start > MAX_SEARCH_INDEX_LINE_CHARS) return;
        const rawLine = buf.toString('utf8', start, end);
        if (rawLine.trim()) {
          const parsed = this.parseNdjsonEntry(rawLine, firstLine, now);
          if (firstLine) {
            firstLine = false;
            if (!parsed || parsed.kind !== 'header' || parsed.v !== 2) return;
            this.applyLoadedCounters(parsed.hits, parsed.misses, false);
          } else if (parsed && parsed.kind === 'entry') {
            this.insertLoadedEntry(parsed.key, parsed.entry, now, false);
          }
        }
      }
      start = end + 1;
    }
  }

  private startStreamingLoad(persistFile: string): void {
    const rawLimit = process.env.SEARCH_CACHE_MAX_STREAM_BYTES;
    const parsedLimit = rawLimit !== undefined && rawLimit.trim() !== '' ? Number(rawLimit) : NaN;
    const maxStreamBytes =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.floor(parsedLimit)
        : MAX_SEARCH_INDEX_STREAM_BYTES;

    const gen = ++this.loadGeneration;
    this.loadingAsync = true;
    const ac = new AbortController();
    const abort = () => {
      if (this.loadAbort !== abort) return;
      this.loadGeneration++;
      this.loadingAsync = false;
      this.loadAbort = null;
      ac.abort();
    };
    this.loadAbort = abort;

    const staged = new Map<string, CacheEntry<unknown>>();
    let stagedHits = 0;
    let stagedMisses = 0;
    let firstLine = true;
    const now = Date.now();

    const processLine = (line: string): void => {
      if (line.length > MAX_SEARCH_INDEX_LINE_CHARS) {
        throw new Error('Search cache NDJSON line exceeded max length');
      }
      if (firstLine) {
        const trimmed = line.trim();
        if (!trimmed) return;
        firstLine = false;
        const parsed = this.parseNdjsonEntry(trimmed, true, now);
        if (!parsed || parsed.kind !== 'header' || parsed.v !== 2) {
          throw new Error('Unsupported search cache stream format');
        }
        if (typeof parsed.hits === 'number' && Number.isFinite(parsed.hits) && parsed.hits >= 0) {
          stagedHits = parsed.hits;
        }
        if (
          typeof parsed.misses === 'number' &&
          Number.isFinite(parsed.misses) &&
          parsed.misses >= 0
        ) {
          stagedMisses = parsed.misses;
        }
        return;
      }

      const parsed = this.parseNdjsonEntry(line, false, now);
      if (!parsed || parsed.kind !== 'entry') return;
      if (staged.has(parsed.key)) {
        staged.delete(parsed.key);
      } else if (staged.size >= this.maxEntries) {
        const oldestKey = staged.keys().next().value;
        if (oldestKey !== undefined) staged.delete(oldestKey);
      }
      staged.set(parsed.key, parsed.entry);
    };

    let decompressedBytes = 0;
    const byteLimiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        decompressedBytes += chunk.length;
        if (decompressedBytes > maxStreamBytes) {
          callback(new Error('Search cache stream exceeded max bytes'));
          return;
        }
        callback(null, chunk);
      }
    });

    const consumeLines = async (source: AsyncIterable<Buffer>): Promise<void> => {
      const decoder = new StringDecoder('utf8');
      let remainder = '';
      for await (const chunk of source) {
        if (gen !== this.loadGeneration) {
          throw new Error('Search cache stream superseded');
        }
        remainder += decoder.write(chunk);
        let nlIdx = remainder.indexOf('\n');
        while (nlIdx !== -1) {
          const line = remainder.slice(0, nlIdx);
          remainder = remainder.slice(nlIdx + 1);
          processLine(line);
          nlIdx = remainder.indexOf('\n');
        }
        if (remainder.length > MAX_SEARCH_INDEX_LINE_CHARS) {
          throw new Error('Search cache NDJSON line exceeded max length');
        }
      }
      remainder += decoder.end();
      if (remainder) {
        processLine(remainder);
      }
      if (firstLine) {
        throw new Error('Empty search cache stream');
      }
    };

    void (async () => {
      try {
        await pipeline(
          fs.createReadStream(persistFile),
          zlib.createGunzip(),
          byteLimiter,
          consumeLines,
          { signal: ac.signal }
        );
        if (ac.signal.aborted || gen !== this.loadGeneration) return;

        // Commit atomically on success: preserve live entries at MRU end and fill remaining slots
        const liveEntries: Array<[string, CacheEntry<unknown>]> = [];
        for (const [k, v] of this.store.entries()) {
          liveEntries.push([k, v]);
        }
        const remaining = Math.max(0, this.maxEntries - liveEntries.length);
        const candidates: Array<[string, CacheEntry<unknown>]> = [];
        for (const [k, v] of staged.entries()) {
          if (!this.store.has(k)) {
            candidates.push([k, v]);
          }
        }
        const toRestore = remaining > 0 ? candidates.slice(-remaining) : [];
        if (toRestore.length > 0) {
          const merged = new Map<string, CacheEntry<unknown>>();
          for (const [k, v] of toRestore) {
            merged.set(k, v);
          }
          for (const [k, v] of liveEntries) {
            merged.set(k, v);
          }
          this.store = merged;
        }
        if (!this.countersReloadedOnPromote) {
          this.hits += stagedHits;
          this.misses += stagedMisses;
        }
      } catch {
        // Discard staged partial state on error, abort, corrupt gzip, or size-limit breach
        staged.clear();
      } finally {
        if (gen === this.loadGeneration) {
          this.loadingAsync = false;
          this.loadAbort = null;
        }
      }
    })();
  }

  private loadFromDisk(): void {
    if (!this.persistFile || this.maxEntries <= 0) return;
    try {
      if (!fs.existsSync(this.persistFile)) return;
      const st = fs.statSync(this.persistFile);
      const rawThreshold = process.env.SEARCH_CACHE_SYNC_MAX_BYTES;
      const parsedThreshold =
        rawThreshold !== undefined && rawThreshold.trim() !== '' ? Number(rawThreshold) : NaN;
      const syncLimitBytes =
        Number.isFinite(parsedThreshold) && parsedThreshold >= 0
          ? Math.floor(parsedThreshold)
          : SYNC_SEARCH_INDEX_MAX_GZ_BYTES;

      if (st.size > syncLimitBytes) {
        this.startStreamingLoad(this.persistFile);
        return;
      }

      const gz = fs.readFileSync(this.persistFile);
      const buf = zlib.gunzipSync(gz, { maxOutputLength: MAX_SEARCH_INDEX_STREAM_BYTES });
      const now = Date.now();
      if (buf.subarray(0, 7).toString('utf8') === '{"v":2,') {
        this.loadNdjsonFromBuffer(buf, now);
        return;
      }

      const data = JSON.parse(buf.toString('utf8')) as {
        hits?: number;
        misses?: number;
        entries?: Array<[string, CacheEntry<unknown>]>;
      };
      this.applyLoadedCounters(data.hits, data.misses);
      if (!Array.isArray(data.entries)) return;
      for (const [k, entry] of data.entries.slice(-this.maxEntries)) {
        this.insertLoadedEntry(k, entry, now);
      }
    } catch {
      // ignore corrupt cache file
    }
  }

  private snapshotValidEntries(): {
    headerLine: string;
    entries: Array<[string, CacheEntry<unknown>]>;
  } {
    const now = Date.now();
    const validEntries: Array<[string, CacheEntry<unknown>]> = [];
    for (const [k, v] of this.store.entries()) {
      if (v.expiresAt > now) {
        validEntries.push([k, v]);
      }
    }
    return {
      headerLine: `${JSON.stringify({ v: 2, hits: this.hits, misses: this.misses })}\n`,
      entries: validEntries.slice(-this.maxEntries)
    };
  }

  private formatBatchLines(entries: Array<[string, CacheEntry<unknown>]>, offset: number): string {
    const end = Math.min(entries.length, offset + NDJSON_BATCH_SIZE);
    let out = '';
    for (let i = offset; i < end; i++) {
      out += `${JSON.stringify(entries[i])}\n`;
    }
    return out;
  }

  private flushSyncToDisk(
    persistFile: string,
    headerLine: string,
    entries: Array<[string, CacheEntry<unknown>]>,
    seq: number,
    version: number
  ): void {
    fs.mkdirSync(path.dirname(persistFile), { recursive: true });
    const tmp = makeTempFilePath(persistFile, seq);
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeSync(fd, zlib.gzipSync(Buffer.from(headerLine, 'utf8'), { level: 1 }));
        for (let i = 0; i < entries.length; i += NDJSON_BATCH_SIZE) {
          const chunk = this.formatBatchLines(entries, i);
          if (chunk) {
            fs.writeSync(fd, zlib.gzipSync(Buffer.from(chunk, 'utf8'), { level: 1 }));
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, persistFile);
      if (this.stateVersion === version && seq === this.writeSeq) {
        this.dirty = false;
      }
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
    }
  }

  public pausePersistence(): void {
    this.persistPaused = true;
  }

  private reloadCountersFromDisk(): void {
    if (!this.persistFile) return;
    let fd: number | null = null;
    try {
      if (!fs.existsSync(this.persistFile)) return;
      fd = fs.openSync(this.persistFile, 'r');
      const head = Buffer.allocUnsafe(1024);
      const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
      if (bytesRead <= 0) return;
      const out = zlib
        .gunzipSync(head.subarray(0, bytesRead), {
          finishFlush: zlib.constants.Z_SYNC_FLUSH,
          maxOutputLength: 256 * 1024
        })
        .toString('utf8');
      const nlIdx = out.indexOf('\n');
      const firstLine = nlIdx >= 0 ? out.slice(0, nlIdx) : out;
      const parsed = this.parseNdjsonEntry(firstLine, true, Date.now());
      if (!parsed || parsed.kind !== 'header' || parsed.v !== 2) return;
      if (typeof parsed.hits === 'number' && Number.isFinite(parsed.hits) && parsed.hits >= 0) {
        this.hits = Math.max(this.hits, parsed.hits);
      }
      if (typeof parsed.misses === 'number' && Number.isFinite(parsed.misses) && parsed.misses >= 0) {
        this.misses = Math.max(this.misses, parsed.misses);
      }
      this.countersReloadedOnPromote = true;
    } catch {
      // ignore corrupt header read
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }

  public resumePersistence(reloadCounters: boolean = false): void {
    if (reloadCounters) {
      this.reloadCountersFromDisk();
    }
    this.persistPaused = false;
  }

  public flushToDisk(sync: boolean = true): void {
    if (this.persistPaused) return;
    if (sync) {
      this.loadAbort?.();
    } else if (this.loadingAsync) {
      return;
    }
    if (sync && this.coldStore) {
      this.coldStore.flushPendingSync();
    }
    if (!this.persistFile || !this.dirty) return;
    const persistFile = this.persistFile;
    if (!sync && this.flushingAsync) return;

    const version = this.stateVersion;
    try {
      const { headerLine, entries } = this.snapshotValidEntries();
      const seq = ++this.writeSeq;
      if (sync) {
        this.flushSyncToDisk(persistFile, headerLine, entries, seq, version);
        return;
      }

      this.flushingAsync = true;
      const tmp = makeTempFilePath(persistFile, seq);
      const formatBatch = this.formatBatchLines.bind(this);
      const getCurSeq = () => this.writeSeq;
      async function* ndjsonChunks(): AsyncGenerator<string> {
        yield headerLine;
        for (let i = 0; i < entries.length; i += NDJSON_BATCH_SIZE) {
          if (seq !== getCurSeq()) return;
          yield formatBatch(entries, i);
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      void (async () => {
        try {
          await fs.promises.mkdir(path.dirname(persistFile), { recursive: true });
          if (seq !== this.writeSeq) return;
          await pipeline(
            Readable.from(ndjsonChunks()),
            zlib.createGzip({ level: 1 }),
            fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
          );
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
    } catch {
      this.flushingAsync = false;
    }
  }
}

const defaultTtl = Number(process.env.CACHE_TTL_MS) || 12 * 60 * 60 * 1000;
const searchCacheMax = Number(process.env.SEARCH_CACHE_MAX) || 15000;
const subtitleCacheMax = Number(process.env.SUBTITLE_CACHE_MAX) || 3500;
export const searchCache = new PersistentSearchCache(defaultTtl, searchCacheMax);
export const subtitleContentCache = new PersistentSubtitleCache(
  24 * 60 * 60 * 1000,
  subtitleCacheMax
);
export const deadUrlCache = new TTLCache<boolean>(6 * 60 * 60 * 1000, 10000);
