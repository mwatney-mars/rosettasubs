import vm from 'vm';
import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp } from '../src/app';
import { encodeConfig, getGeoDefaultLanguages } from '../src/config';
import { searchCache } from '../src/cache';

describe('geo-default languages and intentional /configure selection', () => {
  beforeEach(() => {
    searchCache.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps major countries to local language + English and returns null for unknown', () => {
    expect(getGeoDefaultLanguages('BR')).toEqual(['pob', 'por', 'eng']);
    expect(getGeoDefaultLanguages('pt')).toEqual(['por', 'pob', 'eng']);
    expect(getGeoDefaultLanguages('SA')).toEqual(['ara', 'eng']);
    expect(getGeoDefaultLanguages('TR')).toEqual(['tur', 'eng']);
    expect(getGeoDefaultLanguages('GR')).toEqual(['ell', 'eng']);
    expect(getGeoDefaultLanguages('US')).toEqual(['eng']);
    expect(getGeoDefaultLanguages('XX')).toBeNull();
    expect(getGeoDefaultLanguages(undefined)).toBeNull();
  });

  it('serves BR geo-default languages privately for unconfigured /subtitles/ requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('opensubtitles-v3.strem.io')) {
        return new Response(
          JSON.stringify({
            subtitles: [
              { id: '1001', lang: 'pob', url: 'https://subs5.strem.io/en/download/src-api/file/1001001' },
              { id: '1002', lang: 'eng', url: 'https://subs5.strem.io/en/download/src-api/file/1001002' },
              { id: '1003', lang: 'fre', url: 'https://subs5.strem.io/en/download/src-api/file/1001003' }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const app = createApp({ enablePrewarm: false });
    const res = await request(app)
      .get('/subtitles/movie/tt0133093.json')
      .set('CF-IPCountry', 'BR');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=300');
    expect(res.headers['vary']).toContain('CF-IPCountry');
    const returnedLangs = new Set(
      (res.body.subtitles as Array<{ lang: string }>).map((s) => s.lang)
    );
    expect(returnedLangs.has('pob')).toBe(true);
    expect(returnedLangs.has('eng')).toBe(true);
    expect(returnedLangs.has('fre')).toBe(false);
    expect(fetchMock).toHaveBeenCalled();

    // Configured requests must ignore geo-default and keep shared caching
    const cfg = encodeConfig({ languages: ['jpn'], providers: ['wyzie'], aiMode: 'off' });
    const cfgRes = await request(app)
      .get(`/${cfg}/subtitles/movie/tt0133093.json`)
      .set('CF-IPCountry', 'BR');
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.headers['cache-control']).toContain('s-maxage=3600');
    expect(cfgRes.headers['vary']).toBe('Origin');
  });

  it('starts /configure with no pre-selected languages for new users while preserving saved configs', async () => {
    const app = createApp({ enablePrewarm: false });
    const freshRes = await request(app).get('/configure');
    expect(freshRes.status).toBe(200);
    expect(freshRes.text).toContain('0 selected');
    expect(freshRes.text).toContain('hasEncodedUrlToken && Array.isArray(INITIAL_CONFIG.languages)');
    expect(freshRes.text).not.toContain('detectBrowserSubLangs()');
    expect(freshRes.text).toContain('id="installValidationError"');
    expect(freshRes.text).toContain('id="langRequiredNote"');
    expect(freshRes.text).toContain('id="providersRequiredNote"');
    expect(freshRes.text).toContain('id="providerKeysDrawer"');
    expect(freshRes.text).toContain('id="nuvioInstallBtn"');
    expect(freshRes.text).toContain('data-i18n="compatNote"');
    expect(freshRes.text).toContain('nuvio://');

    const freshScript = freshRes.text.match(/<script>([\s\S]*?)<\/script>/);
    expect(freshScript).not.toBeNull();
    expect(() => new vm.Script(freshScript![1])).not.toThrow();
  });
});
