import fs from 'fs';
import path from 'path';
import { shouldStartPaused } from '../handoff';

export interface SyncFeedbackSnapshot {
  switchesDetected: number;
  trackedContexts: number;
  promotedSubs: number;
  demotedSubs: number;
  activeAdjustments: number;
}

interface SubSignalEntry {
  promoters: Set<string>;
  demoters: Set<string>;
  updatedAt: number;
}

interface PersistedSubSignal {
  promoters: string[];
  demoters: string[];
  updatedAt: number;
}

interface PersistedSyncFeedback {
  switchesDetected: number;
  contexts: Array<[string, Array<[string, PersistedSubSignal]>]>;
}

const RECENT_PICK_TTL_MS = 15 * 60_000;
const MIN_SWITCH_DELAY_MS = 2_000;
const VIDEO_HASH_CTX_TTL_MS = 30 * 60_000;
const SIGNAL_TTL_MS = 60 * 24 * 3600_000;
const MAX_RECENT_PICKS = 20_000;
const MAX_VIDEO_HASH_CTX = 20_000;
const MAX_SIGNAL_CONTEXTS = 5_000;
const MAX_SUBS_PER_CONTEXT = 20;
const MAX_VOTERS_PER_SUB = 32;

export const MIN_DISTINCT_SYNC_USERS = 2;
const PROMOTE_WEIGHT = 6;
const DEMOTE_WEIGHT = 8;
const MAX_SCORE_DELTA = 30;

const WYZIE_NUMERIC_ID_RE = /^wyzie:\/\/id\/(\d{6,12})(?:$|[/?#])/i;
const STREMIO_OS_FILE_ID_RE = /^https?:\/\/[^/]*subs\d*\.strem\.io\/[^?#]*\/src-api\/file\/(\d{6,12})(?:$|[/?#])/i;

export function normalizeSyncSubIdentity(rawUrl: string): string {
  const wyzieMatch = rawUrl.match(WYZIE_NUMERIC_ID_RE);
  if (wyzieMatch) return `osid:${wyzieMatch[1]}`;
  const stremioMatch = rawUrl.match(STREMIO_OS_FILE_ID_RE);
  if (stremioMatch) return `osid:${stremioMatch[1]}`;
  return rawUrl;
}

export function buildSyncContextKey(
  imdbId: string,
  season: number | undefined,
  episode: number | undefined,
  lang: string,
  videoHash: string
): string {
  return [
    imdbId.trim().toLowerCase(),
    season ?? '',
    episode ?? '',
    lang.trim().toLowerCase(),
    videoHash.trim().toLowerCase()
  ].join(':');
}

function buildMediaKey(
  clientHash: string,
  imdbId: string,
  season: number | undefined,
  episode: number | undefined
): string {
  return `${clientHash}:${imdbId.trim().toLowerCase()}:${season ?? ''}:${episode ?? ''}`;
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function capSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) return;
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export class SyncFeedbackStore {
  private readonly persistPath: string;
  private readonly persistInTest: boolean;
  private videoHashByClientMedia = new Map<string, { videoHash: string; ts: number }>();
  private recentPicks = new Map<string, { url: string; ts: number }>();
  private signals = new Map<string, Map<string, SubSignalEntry>>();
  private switchesDetected = 0;
  private dirty = false;
  private persistPaused = shouldStartPaused();

  constructor(options?: { persistPath?: string; persistInTest?: boolean }) {
    this.persistPath =
      options?.persistPath || process.env.SYNC_SIGNALS_FILE || '/data/sync-signals.json';
    this.persistInTest = options?.persistInTest ?? false;

    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    if (!isRenderEdge && (process.env.NODE_ENV !== 'test' || this.persistInTest)) {
      this.loadFromDisk();
      if (process.env.NODE_ENV !== 'test') {
        const timer = setInterval(() => this.flushToDisk(), 30_000);
        timer.unref();
      }
    }
  }

  public rememberVideoHash(
    clientHash: string,
    imdbId: string | undefined,
    season: number | undefined,
    episode: number | undefined,
    videoHash: string | undefined,
    now = Date.now()
  ): void {
    const cleanHash = videoHash?.trim().toLowerCase();
    const cleanImdb = imdbId?.trim().toLowerCase();
    if (!clientHash || !cleanImdb || !cleanHash) return;
    touchLru(
      this.videoHashByClientMedia,
      buildMediaKey(clientHash, cleanImdb, season, episode),
      { videoHash: cleanHash, ts: now },
      MAX_VIDEO_HASH_CTX
    );
  }

  public recordSubtitlePick(params: {
    clientHash: string;
    imdbId?: string;
    season?: number;
    episode?: number;
    lang?: string;
    canonicalUrl: string;
    now?: number;
  }): { recordedSwitch: boolean; contextKey?: string } {
    const { clientHash, imdbId, season, episode, lang, canonicalUrl } = params;
    const now = params.now ?? Date.now();
    if (!clientHash || !imdbId || !lang || !canonicalUrl) {
      return { recordedSwitch: false };
    }

    const mediaKey = buildMediaKey(clientHash, imdbId, season, episode);
    const vhEntry = this.videoHashByClientMedia.get(mediaKey);
    if (!vhEntry || now - vhEntry.ts > VIDEO_HASH_CTX_TTL_MS) {
      return { recordedSwitch: false };
    }

    const subId = normalizeSyncSubIdentity(canonicalUrl);
    const contextKey = buildSyncContextKey(imdbId, season, episode, lang, vhEntry.videoHash);
    const pickKey = `${clientHash}:${contextKey}`;
    const prev = this.recentPicks.get(pickKey);
    touchLru(this.recentPicks, pickKey, { url: subId, ts: now }, MAX_RECENT_PICKS);

    if (!prev || prev.url === subId) {
      return { recordedSwitch: false, contextKey };
    }
    const elapsed = now - prev.ts;
    if (elapsed < MIN_SWITCH_DELAY_MS || elapsed > RECENT_PICK_TTL_MS) {
      return { recordedSwitch: false, contextKey };
    }

    let ctxMap = this.signals.get(contextKey);
    if (!ctxMap) {
      ctxMap = new Map<string, SubSignalEntry>();
    }
    touchLru(this.signals, contextKey, ctxMap, MAX_SIGNAL_CONTEXTS);

    const getOrCreate = (url: string): SubSignalEntry => {
      let entry = ctxMap!.get(url);
      if (!entry) {
        entry = { promoters: new Set(), demoters: new Set(), updatedAt: now };
        touchLru(ctxMap!, url, entry, MAX_SUBS_PER_CONTEXT);
      } else {
        entry.updatedAt = now;
      }
      return entry;
    };

    const rejected = getOrCreate(prev.url);
    rejected.promoters.delete(clientHash);
    capSet(rejected.demoters, clientHash, MAX_VOTERS_PER_SUB);

    const chosen = getOrCreate(subId);
    chosen.demoters.delete(clientHash);
    capSet(chosen.promoters, clientHash, MAX_VOTERS_PER_SUB);

    this.switchesDetected++;
    this.dirty = true;
    return { recordedSwitch: true, contextKey };
  }

  public getScoreAdjustment(contextKey: string, canonicalUrl: string, now = Date.now()): number {
    const ctxMap = this.signals.get(contextKey);
    if (!ctxMap) return 0;
    const subId = normalizeSyncSubIdentity(canonicalUrl);
    const entry = ctxMap.get(subId);
    if (!entry) return 0;
    if (now - entry.updatedAt > SIGNAL_TTL_MS) {
      ctxMap.delete(subId);
      if (ctxMap.size === 0) this.signals.delete(contextKey);
      this.dirty = true;
      return 0;
    }

    const distinctVoters = new Set([...entry.promoters, ...entry.demoters]).size;
    if (distinctVoters < MIN_DISTINCT_SYNC_USERS) {
      return 0;
    }

    const raw = entry.promoters.size * PROMOTE_WEIGHT - entry.demoters.size * DEMOTE_WEIGHT;
    return Math.max(-MAX_SCORE_DELTA, Math.min(MAX_SCORE_DELTA, raw));
  }

  public snapshot(): SyncFeedbackSnapshot {
    let promotedSubs = 0;
    let demotedSubs = 0;
    let activeAdjustments = 0;

    for (const ctxMap of this.signals.values()) {
      for (const entry of ctxMap.values()) {
        if (entry.promoters.size > 0) promotedSubs++;
        if (entry.demoters.size > 0) demotedSubs++;
        const distinct = new Set([...entry.promoters, ...entry.demoters]).size;
        const raw = entry.promoters.size * PROMOTE_WEIGHT - entry.demoters.size * DEMOTE_WEIGHT;
        if (distinct >= MIN_DISTINCT_SYNC_USERS && raw !== 0) {
          activeAdjustments++;
        }
      }
    }

    return {
      switchesDetected: this.switchesDetected,
      trackedContexts: this.signals.size,
      promotedSubs,
      demotedSubs,
      activeAdjustments
    };
  }

  public clearForTests(): void {
    this.videoHashByClientMedia.clear();
    this.recentPicks.clear();
    this.signals.clear();
    this.switchesDetected = 0;
    this.dirty = false;
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8')) as Partial<PersistedSyncFeedback>;
      if (typeof raw.switchesDetected === 'number' && Number.isFinite(raw.switchesDetected)) {
        this.switchesDetected = raw.switchesDetected;
      }
      const cutoff = Date.now() - SIGNAL_TTL_MS;
      const nextSignals = new Map<string, Map<string, SubSignalEntry>>();
      if (Array.isArray(raw.contexts)) {
        for (const [ctxKey, subs] of raw.contexts.slice(-MAX_SIGNAL_CONTEXTS)) {
          if (typeof ctxKey !== 'string' || !Array.isArray(subs)) continue;
          const ctxMap = new Map<string, SubSignalEntry>();
          for (const [url, entry] of subs.slice(-MAX_SUBS_PER_CONTEXT)) {
            if (typeof url !== 'string' || !entry || typeof entry !== 'object') continue;
            const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
            if (updatedAt < cutoff) continue;
            ctxMap.set(url, {
              promoters: new Set(Array.isArray(entry.promoters) ? entry.promoters.slice(-MAX_VOTERS_PER_SUB) : []),
              demoters: new Set(Array.isArray(entry.demoters) ? entry.demoters.slice(-MAX_VOTERS_PER_SUB) : []),
              updatedAt
            });
          }
          if (ctxMap.size > 0) nextSignals.set(ctxKey, ctxMap);
        }
      }
      this.signals = nextSignals;
    } catch {
      // Ignore missing or corrupt signal store
    }
  }

  public pausePersistence(): void {
    this.persistPaused = true;
  }

  public resumePersistence(reloadFromDisk: boolean = false): void {
    if (reloadFromDisk) {
      this.loadFromDisk();
      this.dirty = false;
    }
    this.persistPaused = false;
  }

  public flushToDisk(): void {
    if (this.persistPaused || !this.dirty || (process.env.NODE_ENV === 'test' && !this.persistInTest)) return;
    const tmpPath = `${this.persistPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedSyncFeedback = {
        switchesDetected: this.switchesDetected,
        contexts: Array.from(this.signals.entries())
          .slice(-MAX_SIGNAL_CONTEXTS)
          .map(([ctxKey, ctxMap]) => [
            ctxKey,
            Array.from(ctxMap.entries())
              .slice(-MAX_SUBS_PER_CONTEXT)
              .map(([url, entry]) => [
                url,
                {
                  promoters: Array.from(entry.promoters),
                  demoters: Array.from(entry.demoters),
                  updatedAt: entry.updatedAt
                }
              ])
          ])
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
      this.dirty = false;
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

export const syncFeedback = new SyncFeedbackStore();
