import { describe, expect, it, vi, afterEach } from 'vitest';
import request from 'supertest';
import { RateLimiter } from '../src/rateLimit';
import { createApp } from '../src/app';
import { encodeProxyToken, encodeTranslateToken } from '../src/config';
import { subtitleContentCache } from '../src/cache';
import { canonicalSubtitleCacheUrl } from '../src/providers/fetcher';

function buildSrt(lines: string[]): string {
  return lines
    .map((text, idx) => {
      const s = 1 + idx * 2;
      return `${idx + 1}\n00:00:${String(s).padStart(2, '0')},000 --> 00:00:${String(s + 1).padStart(2, '0')},000\n${text}`;
    })
    .join('\n\n');
}

describe('RateLimiter', () => {
  it('enforces per-IP fixed-window limits independently per scope and resets after windowMs', () => {
    let ts = 1_700_000_000_000;
    const limiter = new RateLimiter({
      enabled: true,
      subtitlesMax: 2,
      manifestMax: 1,
      windowMs: 60_000,
      now: () => ts
    });

    expect(limiter.check('manifest', '198.51.100.1')).toMatchObject({
      allowed: true,
      limit: 1,
      remaining: 0
    });
    const blocked = limiter.check('manifest', '198.51.100.1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(60);

    // Different scope or IP stays allowed
    expect(limiter.check('subtitles', '198.51.100.1').allowed).toBe(true);
    expect(limiter.check('manifest', '198.51.100.2').allowed).toBe(true);

    // After 30s, still blocked with ~30s Retry-After
    ts += 30_000;
    expect(limiter.check('manifest', '198.51.100.1')).toMatchObject({
      allowed: false,
      retryAfterSec: 30
    });

    // After full window, counter resets
    ts += 30_000;
    expect(limiter.check('manifest', '198.51.100.1')).toMatchObject({
      allowed: true,
      remaining: 0
    });
  });

  it('bounds tracked keys under IP spray without crashing', () => {
    const limiter = new RateLimiter({
      enabled: true,
      manifestMax: 5,
      windowMs: 60_000,
      maxKeys: 10
    });
    for (let i = 0; i < 30; i++) {
      expect(limiter.check('manifest', `198.51.100.${i}`).allowed).toBe(true);
    }
  });

  it('returns HTTP 429 with Retry-After on /manifest.json and keys on x-real-client-ip when proxied', async () => {
    const app = createApp({
      enablePrewarm: false,
      rateLimit: {
        enabled: true,
        manifestMax: 2,
        subtitlesMax: 2,
        windowMs: 60_000
      }
    });

    const r1 = await request(app)
      .get('/manifest.json?via=render')
      .set('x-real-client-ip', '203.0.113.50')
      .set('cf-connecting-ip', '10.0.0.1');
    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-limit']).toBe('2');
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');

    const r2 = await request(app)
      .get('/manifest.json?via=render')
      .set('x-real-client-ip', '203.0.113.50')
      .set('cf-connecting-ip', '10.0.0.1');
    expect(r2.status).toBe(200);
    expect(r2.headers['x-ratelimit-remaining']).toBe('0');

    const r3 = await request(app)
      .get('/manifest.json?via=render')
      .set('x-real-client-ip', '203.0.113.50')
      .set('cf-connecting-ip', '10.0.0.1');
    expect(r3.status).toBe(429);
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(r3.body.scope).toBe('manifest');

    // Different real client behind the same proxy IP is NOT blocked
    const other = await request(app)
      .get('/manifest.json?via=render')
      .set('x-real-client-ip', '203.0.113.51')
      .set('cf-connecting-ip', '10.0.0.1');
    expect(other.status).toBe(200);

    // Without ?via=render or RENDER_PROXY_SECRET, spoofed x-real-client-ip is ignored
    const prevSecret = process.env.RENDER_PROXY_SECRET;
    process.env.RENDER_PROXY_SECRET = 'test-secret-xyz';
    try {
      const s1 = await request(app)
        .get('/manifest.json?via=render')
        .set('x-real-client-ip', '198.51.100.1')
        .set('cf-connecting-ip', '198.51.100.99');
      const s2 = await request(app)
        .get('/manifest.json?via=render')
        .set('x-real-client-ip', '198.51.100.2')
        .set('cf-connecting-ip', '198.51.100.99');
      const s3 = await request(app)
        .get('/manifest.json?via=render')
        .set('x-real-client-ip', '198.51.100.3')
        .set('cf-connecting-ip', '198.51.100.99');
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);
      expect(s3.status).toBe(429);
    } finally {
      if (prevSecret === undefined) delete process.env.RENDER_PROXY_SECRET;
      else process.env.RENDER_PROXY_SECRET = prevSecret;
    }
  });

  it('enforces per-IP subMax independently on /sub/:token with Retry-After and no-store', async () => {
    const app = createApp({
      enablePrewarm: false,
      rateLimit: {
        enabled: true,
        manifestMax: 10,
        subtitlesMax: 10,
        subMax: 2,
        windowMs: 60_000
      }
    });

    const ip = '198.51.100.77';
    const r1 = await request(app).get('/sub/invalid-token.srt').set('cf-connecting-ip', ip);
    expect(r1.status).toBe(400);
    expect(r1.headers['x-ratelimit-limit']).toBe('2');
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');

    const r2 = await request(app).get('/sub/invalid-token.srt').set('cf-connecting-ip', ip);
    expect(r2.status).toBe(400);
    expect(r2.headers['x-ratelimit-remaining']).toBe('0');

    const r3 = await request(app).get('/sub/invalid-token.srt').set('cf-connecting-ip', ip);
    expect(r3.status).toBe(429);
    expect(r3.headers['cache-control']).toBe('no-store');
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(r3.body.scope).toBe('sub');

    // Other scopes remain unaffected for the same IP
    const manifestRes = await request(app).get('/manifest.json').set('cf-connecting-ip', ip);
    expect(manifestRes.status).toBe(200);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    subtitleContentCache.clear();
  });

  it('checks both buckets without mutating either when blocked, and normalizes .vtt suffix', () => {
    let ts = 1_700_000_000_000;
    const limiter = new RateLimiter({
      enabled: true,
      subMissMax: 3,
      sameTokenMax: 2,
      sameTokenWindowMs: 5 * 60_000,
      windowMs: 60_000,
      now: () => ts
    });

    const ip = '198.51.100.12';
    // 2 allowed misses on tok-1 (.srt and .vtt share the same key) consume 2 of 3 IP miss slots
    expect(limiter.checkMiss('sub', ip, 'tok-1.srt')).toBeNull();
    expect(limiter.checkMiss('sub', ip, 'tok-1.vtt')).toBeNull();
    // Next 5 repeat-blocked attempts on tok-1 MUST NOT consume the 3rd IP miss slot
    for (let i = 0; i < 5; i++) {
      expect(limiter.checkMiss('sub', ip, 'tok-1.srt')?.code).toBe('repeat_rate_limited');
    }
    // A different token behind the same CGNAT IP still gets the remaining 1 miss slot
    expect(limiter.checkMiss('sub', ip, 'tok-2.srt')).toBeNull();
    // Now the 3rd IP miss slot is exhausted; repeated blocks on tok-3 MUST NOT poison tokenBuckets
    for (let i = 0; i < 4; i++) {
      expect(limiter.checkMiss('sub', ip, 'tok-3.srt')?.code).toBe('rate_limited');
    }
    // After the 1-min IP miss window resets, tok-3 still has its full sameTokenMax=2 budget
    ts += 60_000;
    expect(limiter.checkMiss('sub', ip, 'tok-3.srt')).toBeNull();
    expect(limiter.checkMiss('sub', ip, 'tok-3.srt')).toBeNull();
    expect(limiter.checkMiss('sub', ip, 'tok-3.srt')?.code).toBe('repeat_rate_limited');
  });

  it('bypasses repeat_rate_limited on cached /sub/ hits, enforces it on misses, and avoids caching QA-failed /translate/', async () => {
    subtitleContentCache.clear();
    const goodSrt = buildSrt(
      Array.from({ length: 12 }, (_, i) => `This is valid English subtitle line ${i}`)
    );
    const cachedUrl = 'https://example.com/cached-hit.srt';
    const missUrl = 'https://example.com/uncached-miss.srt';
    const badTrUrl = 'https://example.com/bad-tr.srt';
    subtitleContentCache.set(`sub:${canonicalSubtitleCacheUrl(cachedUrl)}::`, goodSrt);
    subtitleContentCache.set(`sub:${canonicalSubtitleCacheUrl(badTrUrl)}::`, goodSrt);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('translate_a/t')) {
        // Return identical English lines so QA flags mostly_untranslated
        const body = Array.from({ length: 12 }, (_, i) => `This is valid English subtitle line ${i}`);
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('uncached-miss.srt')) {
        // English content served for expectedLang='ara' fails wrong_script and stays uncached.
        return new Response(goodSrt, { status: 200 });
      }
      return new Response('upstream error', { status: 502 });
    });

    const app = createApp({
      enablePrewarm: false,
      rateLimit: {
        enabled: true,
        manifestMax: 50,
        subtitlesMax: 50,
        subMax: 20,
        translateMax: 20,
        dualMax: 20,
        subMissMax: 10,
        translateMissMax: 10,
        dualMissMax: 10,
        sameTokenMax: 2,
        sameTokenWindowMs: 5 * 60_000,
        windowMs: 60_000
      }
    });

    const ip = '198.51.100.88';
    const cachedSubTok = encodeProxyToken({ u: cachedUrl, l: 'eng' });
    // Cached /sub/ hit bypasses sameTokenMax=2
    for (let i = 0; i < 4; i++) {
      const res = await request(app).get(`/sub/${cachedSubTok}.srt`).set('cf-connecting-ip', ip);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=86400, s-maxage=604800, immutable');
    }

    // Uncached /sub/ miss (wrong_script stays uncached and sends no-store) IS blocked after sameTokenMax=2
    const missSubTok = encodeProxyToken({ u: missUrl, l: 'ara' });
    const miss1 = await request(app).get(`/sub/${missSubTok}.srt`).set('cf-connecting-ip', ip);
    expect(miss1.status).toBe(200);
    expect(miss1.headers['cache-control']).toBe('no-store');
    const miss2 = await request(app).get(`/sub/${missSubTok}.srt`).set('cf-connecting-ip', ip);
    expect(miss2.status).toBe(200);
    expect(miss2.headers['cache-control']).toBe('no-store');
    const missBlocked = await request(app).get(`/sub/${missSubTok}.srt`).set('cf-connecting-ip', ip);
    expect(missBlocked.status).toBe(429);
    expect(missBlocked.headers['cache-control']).toBe('no-store');
    expect(missBlocked.body.error).toBe('Too many repeated requests');

    // QA-failed /translate/ responds with Cache-Control: no-store (even with ?via=render)
    const badTrTok = encodeTranslateToken({ src: { u: badTrUrl, l: 'eng' }, fromLang: 'eng', toLang: 'spa' });
    const badTrRes = await request(app).get(`/translate/${badTrTok}.srt?via=render`).set('cf-connecting-ip', ip);
    expect(badTrRes.status).toBe(200);
    expect(badTrRes.headers['cache-control']).toBe('no-store');
    expect(fetchSpy).toHaveBeenCalled();

    // Cached /translate/ hit returns s-maxage + immutable and bypasses sameTokenMax=2
    const okTrUrl = 'https://example.com/ok-tr.srt';
    const trCacheKey = `tr:shared:eng:spa:${canonicalSubtitleCacheUrl(okTrUrl)}::`;
    subtitleContentCache.set(trCacheKey, goodSrt);
    const okTrTok = encodeTranslateToken({ src: { u: okTrUrl, l: 'eng' }, fromLang: 'eng', toLang: 'spa' });
    for (let i = 0; i < 4; i++) {
      const okTrRes = await request(app).get(`/translate/${okTrTok}.srt`).set('cf-connecting-ip', ip);
      expect(okTrRes.status).toBe(200);
      expect(okTrRes.headers['cache-control']).toBe('public, max-age=86400, s-maxage=604800, immutable');
    }
  });

  it('enforces translate/dual outer per-IP flood ceilings', async () => {
    const app = createApp({
      enablePrewarm: false,
      rateLimit: {
        enabled: true,
        manifestMax: 20,
        subtitlesMax: 20,
        subMax: 20,
        translateMax: 2,
        dualMax: 1,
        sameTokenMax: 2,
        sameTokenWindowMs: 5 * 60_000,
        windowMs: 60_000
      }
    });

    const ip = '198.51.100.89';
    expect((await request(app).get('/translate/tok-a.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    expect((await request(app).get('/translate/tok-b.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    const trBlocked = await request(app).get('/translate/tok-c.srt').set('cf-connecting-ip', ip);
    expect(trBlocked.status).toBe(429);
    expect(trBlocked.body.scope).toBe('translate');

    expect((await request(app).get('/dual/d1.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    const dualBlocked = await request(app).get('/dual/d2.srt').set('cf-connecting-ip', ip);
    expect(dualBlocked.status).toBe(429);
    expect(dualBlocked.body.scope).toBe('dual');
  });
});
