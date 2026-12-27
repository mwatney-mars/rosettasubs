import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createStatsApp } from '../src/app';
import { markActiveSlot, shouldStartPaused } from '../src/handoff';
import { MetricsCollector } from '../src/metrics';
import { SyncFeedbackStore } from '../src/providers/syncFeedback';

describe('blue/green handoff', () => {
  it('detects standby mode strictly via active-slot file and clears on markActiveSlot', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-slot-'));
    const slotFile = path.join(dir, '.active-slot');
    const prevFile = process.env.ACTIVE_SLOT_FILE;
    const prevSlot = process.env.SLOT_NAME;
    const prevWait = process.env.WAIT_FOR_PROMOTE;
    try {
      process.env.ACTIVE_SLOT_FILE = slotFile;
      delete process.env.WAIT_FOR_PROMOTE;

      process.env.SLOT_NAME = 'green';
      fs.writeFileSync(slotFile, 'blue\n', 'utf8');
      expect(shouldStartPaused()).toBe(true);

      markActiveSlot();
      expect(fs.readFileSync(slotFile, 'utf8').trim()).toBe('green');
      expect(shouldStartPaused()).toBe(false);

      // No slot file -> active immediately (single-container default)
      fs.unlinkSync(slotFile);
      expect(shouldStartPaused()).toBe(false);
    } finally {
      if (prevFile === undefined) delete process.env.ACTIVE_SLOT_FILE;
      else process.env.ACTIVE_SLOT_FILE = prevFile;
      if (prevSlot === undefined) delete process.env.SLOT_NAME;
      else process.env.SLOT_NAME = prevSlot;
      if (prevWait === undefined) delete process.env.WAIT_FOR_PROMOTE;
      else process.env.WAIT_FOR_PROMOTE = prevWait;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pauses persistence and reloads latest disk state on resumePersistence(true)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-handoff-'));
    const metricsFile = path.join(dir, 'metrics.json');
    const syncFile = path.join(dir, 'sync-signals.json');
    try {
      const m1 = new MetricsCollector({ persistPath: metricsFile, persistInTest: true });
      const m2 = new MetricsCollector({ persistPath: metricsFile, persistInTest: true });
      m2.pausePersistence();

      // m1 writes real state
      m1.recordRequest({
        method: 'GET',
        path: '/manifest.json',
        route: 'manifest',
        status: 200,
        durationMs: 5,
        bytesSent: 100,
        bytesReceived: 0,
        req: {
          method: 'GET',
          path: '/manifest.json',
          originalUrl: '/manifest.json',
          headers: {},
          socket: { remoteAddress: '198.51.100.1' },
          query: {}
        } as never
      });
      m1.flushToDisk();

      // m2 paused flush must NOT clobber m1's file
      m2.flushToDisk();
      expect(JSON.parse(fs.readFileSync(metricsFile, 'utf8')).totalRequests).toBe(1);

      // m2 promotes and reloads m1's flushed count
      m2.resumePersistence(true);
      expect(m2.snapshot().traffic.totalRequests).toBe(1);

      // SyncFeedbackStore respects pause & replaces signals cleanly on reload
      const s1 = new SyncFeedbackStore({ persistPath: syncFile, persistInTest: true });
      const s2 = new SyncFeedbackStore({ persistPath: syncFile, persistInTest: true });
      s2.pausePersistence();
      const t0 = Date.now() - 20_000;
      s1.rememberVideoHash('u1', 'tt1234567', undefined, undefined, 'hash1');
      s1.recordSubtitlePick({
        clientHash: 'u1',
        imdbId: 'tt1234567',
        lang: 'eng',
        canonicalUrl: 'https://example.com/a.srt',
        now: t0
      });
      s1.recordSubtitlePick({
        clientHash: 'u1',
        imdbId: 'tt1234567',
        lang: 'eng',
        canonicalUrl: 'https://example.com/b.srt',
        now: t0 + 15_000
      });
      s1.flushToDisk();
      s2.flushToDisk();
      s2.resumePersistence(true);
      expect(s2.snapshot().switchesDetected).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes private handoff lifecycle endpoints on statsApp and blocks public proxy requests', async () => {
    const onPrepareHandoff = vi.fn();
    const onPromote = vi.fn();
    const onCancelHandoff = vi.fn();
    const statsApp = createStatsApp({ onPrepareHandoff, onPromote, onCancelHandoff });

    const r1 = await request(statsApp).post('/internal/prepare-handoff');
    expect(r1.status).toBe(200);
    expect(onPrepareHandoff).toHaveBeenCalledTimes(1);

    const r2 = await request(statsApp).post('/internal/promote');
    expect(r2.status).toBe(200);
    expect(onPromote).toHaveBeenCalledTimes(1);

    const r3 = await request(statsApp).post('/internal/cancel-handoff');
    expect(r3.status).toBe(200);
    expect(onCancelHandoff).toHaveBeenCalledTimes(1);

    // Public Cloudflare request rejected with 404
    const pub = await request(statsApp)
      .post('/internal/promote')
      .set('cf-connecting-ip', '203.0.113.9');
    expect(pub.status).toBe(404);
  });
});
