import {
  AIProviderName,
  AddonConfig,
  DualTokenPayload,
  ProxyTokenPayload,
  TranslateTokenPayload
} from './types';
import { toIso639_2 } from './languages';

export interface ServerAiConfig {
  aiProvider: AIProviderName;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export function getServerAiConfig(): ServerAiConfig {
  const openaiKey = process.env.OPENAI_API_KEY?.trim() || '';
  const geminiKey = process.env.GEMINI_API_KEY?.trim() || '';
  const aiProvider: AIProviderName = geminiKey ? 'gemini' : openaiKey ? 'openai' : 'gemini';
  const apiKey = aiProvider === 'openai' ? openaiKey : geminiKey;
  return {
    aiProvider,
    apiKey: apiKey || undefined,
    model: process.env.AI_MODEL?.trim() || undefined,
    baseUrl: process.env.AI_BASE_URL?.trim() || undefined
  };
}

const GEO_DEFAULT_LANGUAGES: Record<string, string[]> = {
  BR: ['pob', 'por', 'eng'],
  PT: ['por', 'pob', 'eng'],
  AO: ['por', 'pob', 'eng'],
  MZ: ['por', 'pob', 'eng'],
  ES: ['spa', 'eng'],
  AR: ['spa', 'eng'],
  MX: ['spa', 'eng'],
  CO: ['spa', 'eng'],
  CL: ['spa', 'eng'],
  PE: ['spa', 'eng'],
  VE: ['spa', 'eng'],
  UY: ['spa', 'eng'],
  EC: ['spa', 'eng'],
  SA: ['ara', 'eng'],
  MA: ['ara', 'eng'],
  DZ: ['ara', 'eng'],
  EG: ['ara', 'eng'],
  AE: ['ara', 'eng'],
  IQ: ['ara', 'eng'],
  JO: ['ara', 'eng'],
  KW: ['ara', 'eng'],
  TN: ['ara', 'eng'],
  LB: ['ara', 'eng'],
  QA: ['ara', 'eng'],
  OM: ['ara', 'eng'],
  TR: ['tur', 'eng'],
  RO: ['ron', 'eng'],
  MD: ['ron', 'eng'],
  GR: ['ell', 'eng'],
  CY: ['ell', 'eng'],
  IL: ['heb', 'eng'],
  IN: ['hin', 'eng'],
  FR: ['fre', 'eng'],
  BE: ['fre', 'eng'],
  DE: ['ger', 'eng'],
  AT: ['ger', 'eng'],
  IT: ['ita', 'eng'],
  PL: ['pol', 'eng'],
  NL: ['nld', 'eng'],
  RU: ['rus', 'eng'],
  UA: ['ukr', 'eng'],
  BG: ['bul', 'eng'],
  RS: ['srp', 'eng'],
  HR: ['hrv', 'eng'],
  CZ: ['ces', 'eng'],
  HU: ['hun', 'eng'],
  SE: ['swe', 'eng'],
  NO: ['nor', 'eng'],
  DK: ['dan', 'eng'],
  FI: ['fin', 'eng'],
  ID: ['ind', 'eng'],
  VN: ['vie', 'eng'],
  TH: ['tha', 'eng'],
  KR: ['kor', 'eng'],
  JP: ['jpn', 'eng'],
  CN: ['zho', 'eng'],
  TW: ['zho', 'eng'],
  HK: ['zho', 'eng'],
  IR: ['fas', 'eng'],
  PK: ['urd', 'eng'],
  US: ['eng'],
  GB: ['eng'],
  AU: ['eng'],
  CA: ['eng'],
  NZ: ['eng'],
  IE: ['eng'],
  CH: ['ger', 'fre', 'ita', 'eng'],
  SI: ['slv', 'eng'],
  SK: ['slk', 'eng'],
  BH: ['ara', 'eng'],
  DO: ['spa', 'eng'],
  MK: ['mkd', 'eng'],
  BA: ['bos', 'eng'],
  BD: ['ben', 'eng'],
  MY: ['msa', 'eng'],
  AL: ['sqi', 'eng'],
  ZA: ['eng'],
  KE: ['eng'],
  MT: ['eng'],
  PH: ['eng'],
  NP: ['eng', 'hin']
};

export function getGeoDefaultLanguages(country?: string | null): string[] | null {
  const code = country?.trim().toUpperCase();
  if (!code || code === 'XX' || code === 'T1') return null;
  const langs = GEO_DEFAULT_LANGUAGES[code];
  return langs ? [...langs] : null;
}

export function getDefaultConfig(): AddonConfig {
  const defaultLangs = (process.env.DEFAULT_LANGUAGES || 'eng,spa,fre')
    .split(',')
    .map((l) => toIso639_2(l))
    .filter(Boolean);

  return {
    languages: defaultLangs.length > 0 ? Array.from(new Set(defaultLangs)) : ['eng'],
    providers: ['wyzie', 'opensubtitles', 'subdl'],
    openSubtitlesApiKey: undefined,
    subdlApiKey: undefined,
    aiMode: 'fallback',
    proxySubtitles: true,
    includeHearingImpaired: true,
    removeAds: true,
    dualSubtitles: false,
    dualSubtitlesNativeLang: 'eng'
  };
}

export function encodeConfig(config: Partial<AddonConfig>): string {
  const json = JSON.stringify(config);
  return Buffer.from(json, 'utf8').toString('base64url');
}

export function decodeConfig(encoded?: string): AddonConfig {
  const defaults = getDefaultConfig();
  if (!encoded || encoded === 'configure' || encoded === 'manifest.json') {
    return defaults;
  }

  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(normalized, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as Partial<AddonConfig>;

    const languages =
      Array.isArray(parsed.languages) && parsed.languages.length > 0
        ? Array.from(new Set(parsed.languages.map((l) => toIso639_2(String(l)))))
        : defaults.languages;

    const validProviders = new Set(['wyzie', 'opensubtitles', 'subdl']);
    const providers =
      Array.isArray(parsed.providers) && parsed.providers.length > 0
        ? parsed.providers.filter((p) => validProviders.has(p))
        : defaults.providers;

    return {
      languages,
      providers: providers.length > 0 ? providers : defaults.providers,
      openSubtitlesApiKey: parsed.openSubtitlesApiKey?.trim() || defaults.openSubtitlesApiKey,
      subdlApiKey: parsed.subdlApiKey?.trim() || defaults.subdlApiKey,
      aiMode:
        parsed.aiMode === 'always' || parsed.aiMode === 'off' || parsed.aiMode === 'fallback'
          ? parsed.aiMode
          : defaults.aiMode,
      proxySubtitles:
        typeof parsed.proxySubtitles === 'boolean'
          ? parsed.proxySubtitles
          : defaults.proxySubtitles,
      includeHearingImpaired:
        typeof parsed.includeHearingImpaired === 'boolean'
          ? parsed.includeHearingImpaired
          : defaults.includeHearingImpaired,
      removeAds:
        typeof parsed.removeAds === 'boolean'
          ? parsed.removeAds
          : defaults.removeAds,
      dualSubtitles:
        typeof parsed.dualSubtitles === 'boolean'
          ? parsed.dualSubtitles
          : defaults.dualSubtitles,
      dualSubtitlesNativeLang: parsed.dualSubtitlesNativeLang
        ? toIso639_2(String(parsed.dualSubtitlesNativeLang))
        : defaults.dualSubtitlesNativeLang
    };
  } catch {
    return defaults;
  }
}

export function encodeToken<T>(payload: T): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeToken<T>(token: string): T | null {
  try {
    const clean = token.replace(/\.(srt|vtt)$/i, '');
    const json = Buffer.from(clean, 'base64url').toString('utf8');
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

export function encodeProxyToken(payload: ProxyTokenPayload): string {
  return encodeToken(payload);
}

function salvageTruncatedProxyToken(token: string): ProxyTokenPayload | null {
  try {
    const clean = token.replace(/\.(srt|vtt)$/i, '').replace(/[^A-Za-z0-9_-]/g, '');
    const usableLen = clean.length - (clean.length % 4 === 1 ? 1 : 0);
    if (usableLen < 24) return null;
    const partial = Buffer.from(clean.slice(0, usableLen), 'base64url').toString('utf8');
    const uMatch = partial.match(/"u":"(https?:\/\/[^"\\\s]+)"/);
    if (!uMatch) return null;
    const strField = (key: string): string | undefined =>
      partial.match(new RegExp(`"${key}":"([^"\\\\]+)"`))?.[1];
    const numField = (key: string): number | undefined => {
      const m = partial.match(new RegExp(`"${key}":(\\d+)`));
      return m ? Number(m[1]) : undefined;
    };
    const fmtField = (key: string): ProxyTokenPayload['f'] => {
      const val = strField(key);
      return val === 'srt' || val === 'vtt' || val === 'ass' || val === 'sub' || val === 'zip'
        ? val
        : undefined;
    };
    const fb = strField('fb');
    return {
      u: uMatch[1],
      f: fmtField('f'),
      e: strField('e'),
      fb: fb && fb.startsWith('http') ? fb : undefined,
      fbf: fmtField('fbf'),
      id: strField('id'),
      l: strField('l'),
      se: numField('se'),
      ep: numField('ep')
    };
  } catch {
    return null;
  }
}

export function decodeProxyToken(token: string): ProxyTokenPayload | null {
  return decodeToken<ProxyTokenPayload>(token) || salvageTruncatedProxyToken(token);
}

export function encodeTranslateToken(payload: TranslateTokenPayload): string {
  return encodeToken(payload);
}

export function decodeTranslateToken(token: string): TranslateTokenPayload | null {
  return decodeToken<TranslateTokenPayload>(token);
}

export function encodeDualToken(payload: DualTokenPayload): string {
  return encodeToken(payload);
}

export function decodeDualToken(token: string): DualTokenPayload | null {
  return decodeToken<DualTokenPayload>(token);
}
