import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Request } from 'express';
import { MetricsCollector, compactRequestPathForLog } from '../src/metrics';

function makeReq(ip: string, reqPath = '/manifest.json'): Request {
  return {
    path: reqPath,
    originalUrl: reqPath,
    method: 'GET',
    headers: {
      'cf-connecting-ip': ip,
      'cf-ipcountry': 'US'
    },
    socket: { remoteAddress: '127.0.0.1' },
    ip,
    query: {}
  } as unknown as Request;
}

describe('MetricsCollector persistence and eviction', () => {
  const tempDirs: string[] = [];

  function makeTempMetricsPath(): { dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosettasubs-metrics-'));
    tempDirs.push(dir);
    return { dir, file: path.join(dir, 'metrics.json') };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes user LRU on repeat hits, persists monotonic lifetimeUnique, and avoids 50% truncation or leftover tmp files', () => {
    const { dir, file } = makeTempMetricsPath();
    const collector = new MetricsCollector({
      persistPath: file,
      maxUsers: 4,
      maxMedia: 4,
      persistInTest: true
    });

    const recordHit = (ip: string) =>
      collector.recordRequest({
        req: makeReq(ip),
        status: 200,
        durationMs: 12,
        bytesSent: 100,
        bytesReceived: 0
      });

    recordHit('198.51.100.1');
    recordHit('198.51.100.2');
    recordHit('198.51.100.3');
    recordHit('198.51.100.4');
    // Touch .1 again so .2 becomes the least-recently-used user
    recordHit('198.51.100.1');
    // Adding .5 must evict .2, retaining .1
    recordHit('198.51.100.5');

    const beforeReload = collector.snapshot();
    expect(beforeReload.users.totalUnique).toBe(4);
    expect(beforeReload.users.lifetimeUnique).toBe(5);

    collector.flushToDisk();
    const filesInDir = fs.readdirSync(dir);
    expect(filesInDir).toEqual(['metrics.json']);

    const reloaded = new MetricsCollector({
      persistPath: file,
      maxUsers: 4,
      maxMedia: 4,
      persistInTest: true
    });
    const afterReload = reloaded.snapshot();
    expect(afterReload.users.totalUnique).toBe(4);
    expect(afterReload.users.lifetimeUnique).toBe(5);

    // Repeating .1 should NOT increment lifetimeUnique and should NOT evict anyone
    reloaded.recordRequest({
      req: makeReq('198.51.100.1'),
      status: 200,
      durationMs: 10,
      bytesSent: 50,
      bytesReceived: 0
    });
    expect(reloaded.snapshot().users.lifetimeUnique).toBe(5);

    // Adding a brand new user .6 increments lifetimeUnique monotonically while keeping totalUnique capped at 4
    reloaded.recordRequest({
      req: makeReq('198.51.100.6'),
      status: 200,
      durationMs: 10,
      bytesSent: 50,
      bytesReceived: 0
    });
    expect(reloaded.snapshot().users.totalUnique).toBe(4);
    expect(reloaded.snapshot().users.lifetimeUnique).toBe(6);
  });

  it('retains highest-count topMedia entries on eviction and across flush/reload', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({
      persistPath: file,
      maxUsers: 10,
      maxMedia: 3,
      persistInTest: true
    });

    // Popular title inserted first
    for (let i = 0; i < 5; i++) collector.recordSubtitleQuery('movie', 'tt0111161', ['eng']);
    // Second popular title
    for (let i = 0; i < 3; i++) collector.recordSubtitleQuery('series', 'tt0944947:1:1', ['eng']);
    // Low-count title
    collector.recordSubtitleQuery('movie', 'tt0000001', ['eng']);
    // New title exceeds maxMedia=3 -> must evict tt0000001 (count 1), NOT tt0111161 (count 5)
    for (let i = 0; i < 2; i++) collector.recordSubtitleQuery('movie', 'tt0000002', ['eng']);

    const topBefore = collector.snapshot().topMedia.map((m) => [m.imdbId, m.count]);
    expect(topBefore).toEqual([
      ['tt0111161', 5],
      ['tt0944947', 3],
      ['tt0000002', 2]
    ]);

    collector.flushToDisk();
    const reloaded = new MetricsCollector({
      persistPath: file,
      maxUsers: 10,
      maxMedia: 3,
      persistInTest: true
    });
    const topAfter = reloaded.snapshot().topMedia.map((m) => [m.imdbId, m.count]);
    expect(topAfter).toEqual([
      ['tt0111161', 5],
      ['tt0944947', 3],
      ['tt0000002', 2]
    ]);
  });

  it('reports process uptime in uptimeSeconds even when persisted startedAt is days old', () => {
    const { file } = makeTempMetricsPath();
    const tenDaysAgo = Date.now() - 10 * 24 * 3600 * 1000;
    fs.writeFileSync(
      file,
      JSON.stringify({
        startedAt: tenDaysAgo,
        totalRequests: 42,
        totalBytesSent: 1000,
        totalBytesReceived: 0,
        byRoute: {},
        byStatus: { '2xx': 42, '3xx': 0, '4xx': 0, '5xx': 0 },
        users: [],
        topLanguages: [],
        topMedia: []
      }),
      'utf8'
    );

    const reloaded = new MetricsCollector({
      persistPath: file,
      persistInTest: true
    });
    const snap = reloaded.snapshot();
    expect(snap.startedAt).toBe(new Date(tenDaysAgo).toISOString());
    expect(snap.uptimeSeconds).toBeLessThan(30);
    expect(snap.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('compacts config prefixes without swallowing /subtitles/:type/:id segments', () => {
    const stdB64WithSlash = 'eyJsYW5ndWFnZXMiOlsiZW5nIl0sInByb3ZpZGVycyI6WyJ3eXppZSJdfQ/extraSeg';
    expect(
      compactRequestPathForLog(
        `/${stdB64WithSlash}/subtitles/movie/tt31036941/videoHash=5f49751aa6933efb.json`
      )
    ).toBe('/<cfg>/subtitles/movie/tt31036941/videoHash=5f49751aa6933efb.json');

    const urlSafeCfg = 'eyJsYW5ndWFnZXMiOlsiZW5nIiwic3BhIl0sInByb3ZpZGVycyI6WyJ3eXppZSJdfQ';
    expect(
      compactRequestPathForLog(`/${urlSafeCfg}/subtitles/series/tt0903747:1:3/filename=BB.mkv.json`)
    ).toBe('/<cfg>/subtitles/series/tt0903747:1:3/filename=BB.mkv.json');
    expect(compactRequestPathForLog(`/${urlSafeCfg}/widgets.json`)).toBe('/<cfg>/widgets.json');
  });
});
