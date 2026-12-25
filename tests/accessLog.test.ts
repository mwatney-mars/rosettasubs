import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import type { Request, Response } from 'express';
import {
  AccessLogger,
  buildAccessLogRecord,
  extractCfColo,
  extractUpstreamHost
} from '../src/accessLog';
import { encodeConfig } from '../src/config';
import { createApp } from '../src/app';

function makeMockReq(overrides?: Partial<Request>): Request {
  return {
    method: 'GET',
    path: '/manifest.json',
    originalUrl: '/manifest.json',
    protocol: 'https',
    httpVersion: '1.1',
    query: {},
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    ip: '127.0.0.1',
    ...overrides
  } as unknown as Request;
}

function makeMockRes(statusCode = 200, cacheControl?: string): Response {
  return {
    statusCode,
    getHeader: (name: string) =>
      name.toLowerCase() === 'cache-control' ? cacheControl : undefined
  } as unknown as Response;
}

describe('AccessLogger', () => {
  const tempDirs: string[] = [];

  function makeTempLogDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosettasubs-access-log-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('extracts Cloudflare PoP colo and upstream origin safely', () => {
    expect(extractCfColo('9abc123def456-GRU')).toBe('GRU');
    expect(extractCfColo('9abc123def456-fra')).toBe('FRA');
    expect(extractCfColo('invalid')).toBeNull();
    expect(extractCfColo(null)).toBeNull();

    expect(extractUpstreamHost('https://subs.example.com/secret/token.srt?apiKey=123')).toBe(
      'https://subs.example.com'
    );
    expect(extractUpstreamHost('os://99887766:mykeyhash')).toBe('os://');
    expect(extractUpstreamHost('not-a-url')).toBeNull();
  });

  it('produces anonymized nested JSON object records without raw IP or secrets', () => {
    const secretIp = '203.0.113.42';
    const secretToken = 'super_secret_token_value';
    const req = makeMockReq({
      path: `/sub/${'a'.repeat(32)}.srt`,
      originalUrl: `/sub/${'a'.repeat(32)}.srt?api_key=${secretToken}&via=render`,
      query: { api_key: secretToken, via: 'render' },
      headers: {
        'cf-connecting-ip': secretIp,
        'cf-ipcountry': 'BR',
        'cf-ipcontinent': 'SA',
        'cf-region-code': 'SP',
        'cf-timezone': 'America/Sao_Paulo',
        'cf-ray': '8f1234567890-GRU',
        'user-agent': 'Stremio/4.4.168',
        'accept-language': 'pt-BR,pt;q=0.9',
        referer: `https://rosettasubs.onrender.com/configure?token=${secretToken}`,
        authorization: `Bearer ${secretToken}`,
        cookie: `session=${secretToken}`
      }
    });
    const res = makeMockRes(502, 'public, max-age=86400');

    const record = buildAccessLogRecord({
      req,
      res,
      durationMs: 123.7,
      bytesSent: 512,
      bytesReceived: 0,
      salt: 'test-salt-1',
      now: Date.parse('2026-12-25T22:30:00.000Z'),
      context: {
        subFetch: {
          lang: 'por',
          format: 'srt',
          hasFallback: true,
          fallbackCount: 1,
          imdbId: 'tt0111161',
          season: null,
          episode: null,
          upstreamHost: 'https://dl.opensubtitles.org',
          validToken: true
        },
        error: {
          code: 'http_502',
          message: `Upstream failed at https://dl.opensubtitles.org/file?api_key=${secretToken}`
        }
      }
    });

    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(secretIp);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain('a'.repeat(24));

    expect(record.event).toBe('http.access');
    expect(record.ts).toBe('2026-12-25T22:30:00.000Z');
    expect(record.client).toMatchObject({
      country: 'BR',
      continent: 'SA',
      region: 'SP',
      timezone: 'America/Sao_Paulo',
      cfColo: 'GRU',
      viaRender: true,
      userAgent: 'Stremio/4.4.168',
      acceptLanguage: 'pt-BR,pt;q=0.9',
      refererOrigin: 'https://rosettasubs.onrender.com'
    });
    expect(record.client.anonId).toMatch(/^[a-f0-9]{16}$/);
    expect(record.request).toEqual({
      method: 'GET',
      route: 'subProxy',
      path: '/sub/<token>.srt?api_key=<redacted>&via=render',
      protocol: 'https',
      httpVersion: '1.1',
      queryKeys: ['api_key', 'via'],
      bytesReceived: 0
    });
    expect(record.response).toEqual({
      status: 502,
      durationMs: 124,
      bytesSent: 512,
      cacheControl: 'public, max-age=86400'
    });
    expect(record.subFetch?.upstreamHost).toBe('https://dl.opensubtitles.org');
    expect(record.error?.message).toBe('Upstream failed at https://dl.opensubtitles.org/file');

    const sameSalt = buildAccessLogRecord({
      req,
      res,
      durationMs: 10,
      bytesSent: 0,
      bytesReceived: 0,
      salt: 'test-salt-1'
    });
    const otherSalt = buildAccessLogRecord({
      req,
      res,
      durationMs: 10,
      bytesSent: 0,
      bytesReceived: 0,
      salt: 'test-salt-2'
    });
    expect(sameSalt.client.anonId).toBe(record.client.anonId);
    expect(otherSalt.client.anonId).not.toBe(record.client.anonId);
  });

  it('rotates in-memory salt daily without writing a salt file, and prunes files past retentionDays', async () => {
    const dir = makeTempLogDir();
    fs.writeFileSync(path.join(dir, 'access-2026-12-01.jsonl'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'access-2026-12-20.jsonl'), '{}\n', 'utf8');

    let currentTs = Date.parse('2026-12-25T23:00:00.000Z');
    const logger = new AccessLogger({
      logDir: dir,
      enabled: true,
      retentionDays: 10,
      flushIntervalMs: 0,
      now: () => currentTs
    });
    const r1SameDay = logger.record({
      req: makeMockReq({ headers: { 'cf-connecting-ip': '198.51.100.7', 'cf-ipcountry': 'DE' } }),
      res: makeMockRes(200),
      durationMs: 15,
      bytesSent: 200,
      bytesReceived: 0
    });
    const r2SameDay = logger.record({
      req: makeMockReq({ headers: { 'cf-connecting-ip': '198.51.100.7', 'cf-ipcountry': 'DE' } }),
      res: makeMockRes(200),
      durationMs: 11,
      bytesSent: 180,
      bytesReceived: 0
    });
    await logger.flush();

    expect(r2SameDay?.client.anonId).toBe(r1SameDay?.client.anonId);

    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual([
      'access-2026-12-20.jsonl',
      'access-2026-12-25.jsonl'
    ]);

    currentTs = Date.parse('2026-12-26T00:10:00.000Z');
    const rNextDay = logger.record({
      req: makeMockReq({ headers: { 'cf-connecting-ip': '198.51.100.7', 'cf-ipcountry': 'DE' } }),
      res: makeMockRes(200),
      durationMs: 9,
      bytesSent: 150,
      bytesReceived: 0
    });
    logger.flushSync();
    logger.dispose();

    expect(rNextDay?.client.anonId).not.toBe(r1SameDay?.client.anonId);
    expect(logger.stats()).toEqual({
      enabled: true,
      writtenRecords: 3,
      droppedRecords: 0,
      writeErrors: 0,
      bufferedRecords: 0
    });

    const day25Lines = fs
      .readFileSync(path.join(dir, 'access-2026-12-25.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(day25Lines).toHaveLength(2);
    expect(day25Lines[0].client.country).toBe('DE');
    expect(day25Lines[0].request.route).toBe('manifest');

    const day26Lines = fs
      .readFileSync(path.join(dir, 'access-2026-12-26.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(day26Lines).toHaveLength(1);
    expect(day26Lines[0].client.anonId).toBe(rNextDay?.client.anonId);
  });

  it('enforces maxTotalBytes by deleting oldest days first and counts dropped records on cap/backpressure', async () => {
    const dir = makeTempLogDir();
    fs.writeFileSync(path.join(dir, 'access-2026-12-23.jsonl'), 'x'.repeat(200), 'utf8');
    fs.writeFileSync(path.join(dir, 'access-2026-12-24.jsonl'), 'y'.repeat(200), 'utf8');

    const logger = new AccessLogger({
      logDir: dir,
      enabled: true,
      retentionDays: 90,
      maxTotalBytes: 600,
      maxPendingLines: 2,
      flushIntervalMs: 0,
      salt: 'cap-test-salt',
      now: () => Date.parse('2026-12-25T23:00:00.000Z')
    });

    // First record fills 1/2 buffer; second fills 2/2; third hits maxPendingLines and drops.
    logger.record({
      req: makeMockReq({ headers: { 'cf-connecting-ip': '198.51.100.1', 'cf-ipcountry': 'BR' } }),
      res: makeMockRes(200),
      durationMs: 10,
      bytesSent: 100,
      bytesReceived: 0
    });
    logger.record({
      req: makeMockReq({ headers: { 'cf-connecting-ip': '198.51.100.2', 'cf-ipcountry': 'PT' } }),
      res: makeMockRes(200),
      durationMs: 10,
      bytesSent: 100,
      bytesReceived: 0
    });
    logger.record({
      req: makeMockReq({ headers: { 'cf-connecting-ip': '198.51.100.3', 'cf-ipcountry': 'US' } }),
      res: makeMockRes(200),
      durationMs: 10,
      bytesSent: 100,
      bytesReceived: 0
    });

    expect(logger.stats().droppedRecords).toBe(1);
    await logger.flush();
    // Both old files must be deleted to stay within 600 bytes, and today's batch (~850B > 600B) dropped.
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(logger.stats().droppedRecords).toBe(3);
    expect(logger.stats().writtenRecords).toBe(0);

    const prom = logger.prometheusMetrics();
    expect(prom).toContain('rosettasubs_access_log_written_total 0');
    expect(prom).toContain('rosettasubs_access_log_dropped_total 3');
    expect(prom).toContain('rosettasubs_access_log_write_errors_total 0');
    logger.dispose();
  });

  it('captures rich anonymous context across Express routes and skips /health and /metrics', async () => {
    const dir = makeTempLogDir();
    const logger = new AccessLogger({
      logDir: dir,
      enabled: true,
      salt: 'integration-salt',
      flushIntervalMs: 0,
      now: () => Date.parse('2026-12-25T21:30:00.000Z')
    });
    const app = createApp({ enablePrewarm: false, accessLogger: logger });
    const cfgToken = encodeConfig({
      languages: ['por', 'eng'],
      providers: ['wyzie'],
      aiProvider: 'gemini',
      aiApiKey: 'sk-secret-user-key-999',
      aiMode: 'fallback',
      proxySubtitles: true,
      includeHearingImpaired: true,
      dualSubtitles: true,
      dualSubtitlesNativeLang: 'por'
    });

    await request(app)
      .get('/health')
      .set('cf-connecting-ip', '198.51.100.1')
      .expect(200);

    await request(app)
      .get('/metrics')
      .set('cf-connecting-ip', '198.51.100.1');

    await request(app)
      .get(`/${cfgToken}/manifest.json`)
      .set('cf-connecting-ip', '198.51.100.20')
      .set('cf-ipcountry', 'PT')
      .set('cf-ray', '999999-LIS')
      .expect(200);

    await request(app)
      .get('/sub/invalidtoken1234567890')
      .set('cf-connecting-ip', '198.51.100.20')
      .set('cf-ipcountry', 'PT')
      .expect(400);

    await request(app)
      .post('/api/multimodal/transcribe')
      .set('cf-connecting-ip', '198.51.100.21')
      .set('cf-ipcountry', 'BR')
      .send({
        mediaBase64: 'YWJj',
        mimeType: 'audio/mp3',
        targetLang: 'por'
      })
      .expect(401);

    logger.flushSync();
    logger.dispose();

    const rawFile = fs.readFileSync(path.join(dir, 'access-2026-12-25.jsonl'), 'utf8');
    expect(rawFile).not.toContain('198.51.100.20');
    expect(rawFile).not.toContain('198.51.100.21');
    expect(rawFile).not.toContain('sk-secret-user-key-999');
    expect(rawFile).not.toContain('YWJj');
    expect(rawFile).not.toContain('invalidtoken1234567890');

    const records = rawFile
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toHaveLength(3);

    const [manifestRec, subRec, transcribeRec] = records;
    expect(manifestRec.request.route).toBe('manifest');
    expect(manifestRec.client.country).toBe('PT');
    expect(manifestRec.client.cfColo).toBe('LIS');
    expect(manifestRec.config).toMatchObject({
      isConfigured: true,
      languages: ['por', 'eng'],
      dualSubtitles: true,
      dualNativeLang: 'por',
      hasByokAi: true
    });

    expect(subRec.request.route).toBe('subProxy');
    expect(subRec.response.status).toBe(400);
    expect(subRec.subFetch.validToken).toBe(false);
    expect(subRec.error.code).toBe('invalid_token');

    expect(transcribeRec.request.route).toBe('transcribe');
    expect(transcribeRec.response.status).toBe(401);
    expect(transcribeRec.transcribe).toMatchObject({
      targetLang: 'por',
      mimeType: 'audio/mp3',
      hasByokAi: false
    });
    expect(transcribeRec.error.code).toBe('missing_api_key');
  });
});
