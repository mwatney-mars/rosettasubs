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
    expect(getGeoDefaultLanguages('CZ')).toEqual(['ces', 'eng']);
    expect(getGeoDefaultLanguages('CH')).toEqual(['ger', 'fre', 'ita', 'eng']);
    expect(getGeoDefaultLanguages('MK')).toEqual(['mkd', 'eng']);
    expect(getGeoDefaultLanguages('SI')).toEqual(['slv', 'eng']);
    expect(getGeoDefaultLanguages('BD')).toEqual(['ben', 'eng']);
    expect(getGeoDefaultLanguages('MY')).toEqual(['msa', 'eng']);
    expect(getGeoDefaultLanguages('AL')).toEqual(['sqi', 'eng']);
    expect(getGeoDefaultLanguages('BH')).toEqual(['ara', 'eng']);
    expect(getGeoDefaultLanguages('DO')).toEqual(['spa', 'eng']);
    expect(getGeoDefaultLanguages('ZA')).toEqual(['eng']);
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
    expect(freshScript![1]).not.toContain('browserSubLangs');

    // Execute inline script against a lightweight fake DOM to catch runtime ReferenceErrors
    const makeEl = (tag = 'div') => {
      const listeners = new Map<string, Array<(e?: unknown) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        value: '',
        checked: false,
        type: 'text',
        href: '#',
        textContent: '',
        innerHTML: '',
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        open: false,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          toggle: (c: string, force?: boolean) => {
            if (force === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
            else if (force) classes.add(c);
            else classes.delete(c);
          },
          contains: (c: string) => classes.has(c)
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        appendChild: () => {},
        addEventListener: (ev: string, fn: (e?: unknown) => void) => {
          const arr = listeners.get(ev) || [];
          arr.push(fn);
          listeners.set(ev, arr);
        },
        dispatchEvent: (ev: string) => {
          (listeners.get(ev) || []).forEach((fn) => fn({ preventDefault: () => {} }));
        },
        scrollIntoView: () => {},
        offsetWidth: 0
      };
      return el;
    };

    const elements = new Map<string, ReturnType<typeof makeEl>>();
    const getEl = (id: string) => {
      if (!elements.has(id)) elements.set(id, makeEl());
      return elements.get(id)!;
    };
    const i18nNode = makeEl('span');
    i18nNode.setAttribute('data-i18n', 'installNuvio');
    const docEl = makeEl('html');
    const sandbox = {
      console,
      window: {
        location: { pathname: '/configure', origin: 'https://rosettasubs.mwatney.com' },
        navigator: { languages: ['en-US'], language: 'en-US' }
      },
      navigator: {
        languages: ['en-US'],
        language: 'en-US',
        clipboard: { writeText: async () => {} }
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      document: {
        documentElement: docEl,
        getElementById: getEl,
        createElement: makeEl,
        createTextNode: (t: string) => ({ textContent: t }),
        querySelectorAll: (sel: string) => (sel === '[data-i18n]' ? [i18nNode] : [])
      },
      TextEncoder,
      btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
      setTimeout,
      clearTimeout
    };
    vm.runInNewContext(freshScript![1], sandbox);
    expect(i18nNode.textContent).toBe('Install in Nuvio');

    const uiSelect = getEl('uiLangSelect');
    uiSelect.value = 'pt';
    (uiSelect.dispatchEvent as (ev: string) => void)('change');
    expect(docEl.lang).toBe('pt');
    expect(i18nNode.textContent).toBe('Instalar no Nuvio');
    // Switching UI language must NOT silently pre-select subtitle languages (e.g. por instead of pob)
    expect(getEl('manifestUrlBox').textContent).toContain('Passo 01');
    expect(getEl('installBtn').href).toBe('#');
    expect(getEl('starCalloutCard').classList.contains('visible')).toBe(false);

    // Returning configured visitors auto-reveal the star callout with src=returning
    const retElements = new Map<string, ReturnType<typeof makeEl>>();
    const getRetEl = (id: string) => {
      if (!retElements.has(id)) retElements.set(id, makeEl());
      return retElements.get(id)!;
    };
    const retDocEl = makeEl('html');
    const beaconCalls: string[] = [];
    const retSandbox = {
      console,
      window: {
        location: {
          pathname: '/eyJsYW5ndWFnZXMiOlsiZW5nIl0sInByb3ZpZGVycyI6WyJ3eXppZSJdfQ/configure',
          origin: 'https://rosettasubs.mwatney.com'
        },
        navigator: { languages: ['en-US'], language: 'en-US' }
      },
      navigator: {
        languages: ['en-US'],
        language: 'en-US',
        sendBeacon: (url: string) => {
          beaconCalls.push(url);
          return true;
        },
        clipboard: { writeText: async () => {} }
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      document: {
        documentElement: retDocEl,
        getElementById: getRetEl,
        createElement: makeEl,
        createTextNode: (t: string) => ({ textContent: t }),
        querySelectorAll: () => []
      },
      TextEncoder,
      btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
      setTimeout,
      clearTimeout
    };
    vm.runInNewContext(freshScript![1], retSandbox);
    expect(getRetEl('starCalloutCard').classList.contains('visible')).toBe(true);
    expect(getRetEl('starCalloutBtn').href).toBe('/go/star?src=returning');
    expect(getRetEl('starCalloutHeadline').textContent).toBe('Enjoying RosettaSubs?');
    expect(getRetEl('preInstallStarRow').style.display).toBe('none');
    const retUiSelect = getRetEl('uiLangSelect');
    retUiSelect.value = 'pt';
    (retUiSelect.dispatchEvent as (ev: string) => void)('change');
    expect(getRetEl('starCalloutHeadline').textContent).toBe('Curtindo o RosettaSubs?');
    (getRetEl('installBtn').dispatchEvent as (ev: string) => void)('click');
    expect(beaconCalls).toContain('/go/install?method=stremio');
    expect(getRetEl('starCalloutBtn').href).toBe('/go/star?src=post');
  });
});
