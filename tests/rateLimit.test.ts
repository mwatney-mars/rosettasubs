import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { RateLimiter } from '../src/rateLimit';
import { createApp } from '../src/app';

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

  it('enforces translate/dual per-IP limits and blocks repeated same-(IP, token) loops', async () => {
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

    const ip = '198.51.100.88';
    // translate per-IP cap
    expect((await request(app).get('/translate/tok-a.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    expect((await request(app).get('/translate/tok-b.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    const trBlocked = await request(app).get('/translate/tok-c.srt').set('cf-connecting-ip', ip);
    expect(trBlocked.status).toBe(429);
    expect(trBlocked.body.scope).toBe('translate');

    // dual per-IP cap
    expect((await request(app).get('/dual/d1.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    const dualBlocked = await request(app).get('/dual/d2.srt').set('cf-connecting-ip', ip);
    expect(dualBlocked.status).toBe(429);
    expect(dualBlocked.body.scope).toBe('dual');

    // same-(IP, token) repeat cap on /sub/ while different token still passes
    expect((await request(app).get('/sub/same-tok.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    expect((await request(app).get('/sub/same-tok.srt').set('cf-connecting-ip', ip)).status).toBe(400);
    const repBlocked = await request(app).get('/sub/same-tok.srt').set('cf-connecting-ip', ip);
    expect(repBlocked.status).toBe(429);
    expect(repBlocked.headers['cache-control']).toBe('no-store');
    expect(repBlocked.body.error).toBe('Too many repeated requests');
    expect((await request(app).get('/sub/other-tok.srt').set('cf-connecting-ip', ip)).status).toBe(400);
  });
});
