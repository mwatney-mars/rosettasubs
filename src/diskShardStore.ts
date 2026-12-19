import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';

const MAX_COLD_ENTRY_GUNZIP_BYTES = 4 * 1024 * 1024;

interface StoredColdRecord<T> {
  key: string;
  value: T;
  expiresAt: number;
}

interface PendingColdWrite<T> {
  value: T;
  expiresAt: number;
  seq: number;
}

export function makeTempFilePath(targetFile: string, seq: number): string {
  return `${targetFile}.${process.pid}.${seq}.${crypto.randomBytes(4).toString('hex')}.tmp`;
}

export function writeTempFileExclusive(targetFile: string, seq: number, data: Buffer): string {
  const tmpFile = makeTempFilePath(targetFile, seq);
  fs.writeFileSync(tmpFile, data, { flag: 'wx', mode: 0o600 });
  return tmpFile;
}

export function scanAndSweepShardDirectory(
  diskDir: string,
  suffix: string,
  maxTtlMs: number
): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  try {
    fs.mkdirSync(diskDir, { recursive: true });
    const now = Date.now();
    for (const shard of fs.readdirSync(diskDir, { withFileTypes: true })) {
      if (!shard.isDirectory()) continue;
      const shardPath = path.join(diskDir, shard.name);
      for (const entry of fs.readdirSync(shardPath, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
        const fullPath = path.join(shardPath, entry.name);
        try {
          const st = fs.statSync(fullPath);
          if (now - st.mtimeMs > maxTtlMs) {
            fs.unlinkSync(fullPath);
          } else {
            files++;
            bytes += st.size;
          }
        } catch {
          // ignore concurrent cleanup
        }
      }
    }
  } catch {
    // ignore read-only volume errors
  }
  return { files, bytes };
}

export class DiskShardStore<T> {
  private diskFiles = 0;
  private diskBytes = 0;
  private writeSeq = 0;
  private generation = 0;
  private readonly pending = new Map<string, PendingColdWrite<T>>();

  constructor(
    private readonly diskDir: string,
    private readonly maxTtlMs: number
  ) {
    const initial = scanAndSweepShardDirectory(this.diskDir, '.json.gz', this.maxTtlMs);
    this.diskFiles = initial.files;
    this.diskBytes = initial.bytes;
  }

  private getFilePath(key: string): { dir: string; file: string } {
    const hash = crypto.createHash('sha256').update(key).digest('hex');
    const dir = path.join(this.diskDir, hash.slice(0, 2));
    return { dir, file: path.join(dir, `${hash}.json.gz`) };
  }

  public hasFileOrPending(key: string): boolean {
    if (this.pending.has(key)) return true;
    try {
      return fs.existsSync(this.getFilePath(key).file);
    } catch {
      return false;
    }
  }

  public readEntrySync(key: string, now: number): { value: T; expiresAt: number } | undefined {
    const inFlight = this.pending.get(key);
    if (inFlight) {
      return inFlight.expiresAt > now
        ? { value: inFlight.value, expiresAt: inFlight.expiresAt }
        : undefined;
    }

    const loc = this.getFilePath(key);
    try {
      if (!fs.existsSync(loc.file)) return undefined;
      const st = fs.statSync(loc.file);
      if (now - st.mtimeMs > this.maxTtlMs) {
        this.removeExpiredFile(loc.file, st.size);
        return undefined;
      }
      const compressed = fs.readFileSync(loc.file);
      const raw = zlib
        .gunzipSync(compressed, { maxOutputLength: MAX_COLD_ENTRY_GUNZIP_BYTES })
        .toString('utf8');
      const parsed = JSON.parse(raw) as Partial<StoredColdRecord<T>>;
      if (
        parsed.key !== key ||
        typeof parsed.expiresAt !== 'number' ||
        !Number.isFinite(parsed.expiresAt) ||
        parsed.expiresAt <= now
      ) {
        this.removeExpiredFile(loc.file, st.size);
        return undefined;
      }
      return { value: parsed.value as T, expiresAt: parsed.expiresAt };
    } catch {
      return undefined;
    }
  }

  private removeExpiredFile(filePath: string, byteSize: number): void {
    try {
      fs.unlinkSync(filePath);
      this.diskFiles = Math.max(0, this.diskFiles - 1);
      this.diskBytes = Math.max(0, this.diskBytes - byteSize);
    } catch {
      // ignore race
    }
  }

  private writeRecordSync(key: string, value: T, expiresAt: number): void {
    const loc = this.getFilePath(key);
    const seq = ++this.writeSeq;
    let tmpFile: string | undefined;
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
      const payload = JSON.stringify({ key, value, expiresAt });
      const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 1 });
      tmpFile = writeTempFileExclusive(loc.file, seq, gz);
      fs.renameSync(tmpFile, loc.file);
      if (!existed) this.diskFiles++;
      this.diskBytes = Math.max(0, this.diskBytes - prevSize + gz.length);
    } catch {
      if (tmpFile) {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          // ignore cleanup error
        }
      }
    }
  }

  public writeEntry(key: string, value: T, expiresAt: number, syncImmediate: boolean): void {
    if (!key || expiresAt <= Date.now()) return;
    if (syncImmediate) {
      this.pending.delete(key);
      this.writeRecordSync(key, value, expiresAt);
      return;
    }

    const seq = ++this.writeSeq;
    const gen = this.generation;
    this.pending.set(key, { value, expiresAt, seq });
    const loc = this.getFilePath(key);
    const payload = JSON.stringify({ key, value, expiresAt });

    zlib.gzip(Buffer.from(payload, 'utf8'), { level: 1 }, (gzErr, gz) => {
      if (gzErr || !gz) {
        if (gen === this.generation && this.pending.get(key)?.seq === seq) {
          this.pending.delete(key);
        }
        return;
      }
      if (gen !== this.generation || this.pending.get(key)?.seq !== seq) {
        return;
      }
      void this.commitAsyncBuffer(key, loc, gz, gen, seq);
    });
  }

  private async commitAsyncBuffer(
    key: string,
    loc: { dir: string; file: string },
    gz: Buffer,
    gen: number,
    seq: number
  ): Promise<void> {
    const tmpFile = makeTempFilePath(loc.file, seq);
    try {
      await fs.promises.mkdir(loc.dir, { recursive: true });
      if (gen !== this.generation || this.pending.get(key)?.seq !== seq) return;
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
      if (gen !== this.generation || this.pending.get(key)?.seq !== seq) {
        await fs.promises.unlink(tmpFile).catch(() => {});
        return;
      }
      await fs.promises.rename(tmpFile, loc.file);
      if (gen === this.generation && this.pending.get(key)?.seq === seq) {
        this.pending.delete(key);
      }
      if (!existed) this.diskFiles++;
      this.diskBytes = Math.max(0, this.diskBytes - prevSize + gz.length);
    } catch {
      if (gen === this.generation && this.pending.get(key)?.seq === seq) {
        this.pending.delete(key);
      }
      await fs.promises.unlink(tmpFile).catch(() => {});
    }
  }

  public flushPendingSync(): void {
    if (this.pending.size === 0) return;
    const now = Date.now();
    const snapshot = Array.from(this.pending.entries());
    this.pending.clear();
    for (const [key, item] of snapshot) {
      if (item.expiresAt > now) {
        this.writeRecordSync(key, item.value, item.expiresAt);
      }
    }
  }

  public clear(): void {
    this.generation++;
    this.pending.clear();
    try {
      fs.rmSync(this.diskDir, { recursive: true, force: true });
      fs.mkdirSync(this.diskDir, { recursive: true });
      this.diskFiles = 0;
      this.diskBytes = 0;
    } catch {
      // ignore cleanup error
    }
  }

  public stats(): { diskFiles: number; diskBytes: number } {
    return { diskFiles: this.diskFiles, diskBytes: this.diskBytes };
  }
}
