export interface LanguageEntry {
  iso639_2: string; // Stremio standard (e.g. 'eng', 'spa', 'fre', 'pob')
  iso639_1: string; // 2-letter / BCP-47 code (e.g. 'en', 'es', 'fr', 'pt-BR')
  subdlCode: string; // SubDL language code
  name: string;
}

export const LANGUAGES: LanguageEntry[] = [
  { iso639_2: 'eng', iso639_1: 'en', subdlCode: 'EN', name: 'English' },
  { iso639_2: 'spa', iso639_1: 'es', subdlCode: 'ES', name: 'Spanish' },
  { iso639_2: 'fre', iso639_1: 'fr', subdlCode: 'FR', name: 'French' },
  { iso639_2: 'ger', iso639_1: 'de', subdlCode: 'DE', name: 'German' },
  { iso639_2: 'ita', iso639_1: 'it', subdlCode: 'IT', name: 'Italian' },
  { iso639_2: 'por', iso639_1: 'pt-pt', subdlCode: 'PT', name: 'Portuguese' },
  { iso639_2: 'pob', iso639_1: 'pt-br', subdlCode: 'BR_PT', name: 'Portuguese (Brazil)' },
  { iso639_2: 'rus', iso639_1: 'ru', subdlCode: 'RU', name: 'Russian' },
  { iso639_2: 'jpn', iso639_1: 'ja', subdlCode: 'JA', name: 'Japanese' },
  { iso639_2: 'kor', iso639_1: 'ko', subdlCode: 'KO', name: 'Korean' },
  { iso639_2: 'zho', iso639_1: 'zh-cn', subdlCode: 'ZH', name: 'Chinese (Simplified)' },
  { iso639_2: 'ara', iso639_1: 'ar', subdlCode: 'AR', name: 'Arabic' },
  { iso639_2: 'hin', iso639_1: 'hi', subdlCode: 'HI', name: 'Hindi' },
  { iso639_2: 'tur', iso639_1: 'tr', subdlCode: 'TR', name: 'Turkish' },
  { iso639_2: 'pol', iso639_1: 'pl', subdlCode: 'PL', name: 'Polish' },
  { iso639_2: 'nld', iso639_1: 'nl', subdlCode: 'NL', name: 'Dutch' },
  { iso639_2: 'swe', iso639_1: 'sv', subdlCode: 'SV', name: 'Swedish' },
  { iso639_2: 'nor', iso639_1: 'no', subdlCode: 'NO', name: 'Norwegian' },
  { iso639_2: 'dan', iso639_1: 'da', subdlCode: 'DA', name: 'Danish' },
  { iso639_2: 'fin', iso639_1: 'fi', subdlCode: 'FI', name: 'Finnish' },
  { iso639_2: 'ell', iso639_1: 'el', subdlCode: 'EL', name: 'Greek' },
  { iso639_2: 'heb', iso639_1: 'he', subdlCode: 'HE', name: 'Hebrew' },
  { iso639_2: 'tha', iso639_1: 'th', subdlCode: 'TH', name: 'Thai' },
  { iso639_2: 'vie', iso639_1: 'vi', subdlCode: 'VI', name: 'Vietnamese' },
  { iso639_2: 'ind', iso639_1: 'id', subdlCode: 'ID', name: 'Indonesian' },
  { iso639_2: 'ces', iso639_1: 'cs', subdlCode: 'CS', name: 'Czech' },
  { iso639_2: 'hun', iso639_1: 'hu', subdlCode: 'HU', name: 'Hungarian' },
  { iso639_2: 'ron', iso639_1: 'ro', subdlCode: 'RO', name: 'Romanian' },
  { iso639_2: 'ukr', iso639_1: 'uk', subdlCode: 'UK', name: 'Ukrainian' },
  { iso639_2: 'bul', iso639_1: 'bg', subdlCode: 'BG', name: 'Bulgarian' },
  { iso639_2: 'hrv', iso639_1: 'hr', subdlCode: 'HR', name: 'Croatian' },
  { iso639_2: 'srp', iso639_1: 'sr', subdlCode: 'SR', name: 'Serbian' },
  { iso639_2: 'slk', iso639_1: 'sk', subdlCode: 'SK', name: 'Slovak' },
  { iso639_2: 'slv', iso639_1: 'sl', subdlCode: 'SL', name: 'Slovenian' }
];

const BY_ISO2 = new Map<string, LanguageEntry>();
const BY_ISO1 = new Map<string, LanguageEntry>();
const BY_SUBDL = new Map<string, LanguageEntry>();
const BY_NAME = new Map<string, LanguageEntry>();

for (const entry of LANGUAGES) {
  BY_ISO2.set(entry.iso639_2.toLowerCase(), entry);
  BY_ISO1.set(entry.iso639_1.toLowerCase(), entry);
  BY_SUBDL.set(entry.subdlCode.toLowerCase(), entry);
  BY_NAME.set(entry.name.toLowerCase(), entry);
}

// Aliases for ISO 639-2/T vs 639-2/B, OpenSubtitles legacy codes, and SubDL variants
const ISO2_ALIASES: Record<string, string> = {
  fra: 'fre',
  deu: 'ger',
  nld: 'nld',
  dut: 'nld',
  zho: 'zho',
  chi: 'zho',
  zht: 'zho',
  zhe: 'zho',
  zh: 'zho',
  ze: 'zho',
  'zh-cn': 'zho',
  'zh_cn': 'zho',
  'zh-tw': 'zho',
  'zh_tw': 'zho',
  'zh-ca': 'zho',
  'zh_bg': 'zho',
  chinese: 'zho',
  'chinese bg code': 'zho',
  'chinese (simplified)': 'zho',
  'chinese (traditional)': 'zho',
  'chinese (cantonese)': 'zho',
  'chinese bilingual': 'zho',
  ces: 'ces',
  cze: 'ces',
  ell: 'ell',
  gre: 'ell',
  ron: 'ron',
  rum: 'ron',
  slk: 'slk',
  slo: 'slk',
  hrv: 'hrv',
  scr: 'hrv',
  srp: 'srp',
  scc: 'srp',
  nob: 'nor',
  nno: 'nor',
  iw: 'heb',
  in: 'ind',
  'pt-br': 'pob',
  'pt_br': 'pob',
  br_pt: 'pob',
  pb: 'pob',
  'brazilian portuguese': 'pob',
  'brazillian portuguese': 'pob',
  'portuguese (brazil)': 'pob',
  'portuguese (br)': 'pob',
  'portuguese-br': 'pob',
  pt: 'por',
  'pt-pt': 'por',
  'pt_pt': 'por',
  pm: 'por',
  'portuguese (mz)': 'por',
  ea: 'spa',
  sp: 'spa',
  spl: 'spa',
  spn: 'spa',
  'es-la': 'spa',
  'es-es': 'spa',
  'es-419': 'spa',
  'spanish (la)': 'spa',
  'spanish (eu)': 'spa',
  'spanish (latin america)': 'spa',
  'spanish (spain)': 'spa',
  'zh-hans': 'zho',
  'zh-hant': 'zho',
  'zh-hk': 'zho',
  fa: 'fas',
  per: 'fas',
  fil: 'tgl',
  tl: 'tgl',
  ms: 'msa',
  may: 'msa',
  ca: 'cat',
  eu: 'eus',
  gl: 'glg',
  et: 'est',
  lv: 'lav',
  lt: 'lit',
  mk: 'mkd',
  bs: 'bos',
  sq: 'sqi',
  alb: 'sqi',
  is: 'isl',
  ice: 'isl',
  ur: 'urd',
  bn: 'ben',
  ta: 'tam',
  te: 'tel',
  ml: 'mal',
  af: 'afr',
  sw: 'swa',
  uz: 'uzb',
  kk: 'kaz',
  az: 'aze',
  ka: 'kat',
  geo: 'kat',
  hy: 'hye',
  arm: 'hye',
  be: 'bel',
  cy: 'cym',
  wel: 'cym',
  ga: 'gle',
  mt: 'mlt',
  ne: 'nep',
  si: 'sin',
  km: 'khm',
  lo: 'lao',
  my: 'mya',
  bur: 'mya',
  mn: 'mon',
  kn: 'kan',
  gu: 'guj',
  mr: 'mar',
  pa: 'pan',
  jv: 'jav',
  su: 'sun',
  so: 'som',
  am: 'amh',
  ku: 'kur',
  ps: 'pus'
};

export function parseSubtitleLanguage(codeOrName: string): string | null {
  const clean = codeOrName.trim().toLowerCase();
  if (!clean) return null;
  if (Object.hasOwn(ISO2_ALIASES, clean)) {
    return ISO2_ALIASES[clean];
  }
  const by2 = BY_ISO2.get(clean);
  if (by2) return by2.iso639_2;
  const by1 = BY_ISO1.get(clean);
  if (by1) return by1.iso639_2;
  const bySubdl = BY_SUBDL.get(clean);
  if (bySubdl) return bySubdl.iso639_2;
  if (clean.includes('-') || clean.includes('_')) {
    const base = clean.split(/[-_]/)[0];
    if (Object.hasOwn(ISO2_ALIASES, base)) return ISO2_ALIASES[base];
    const byBase = BY_ISO1.get(base);
    if (byBase) return byBase.iso639_2;
  }
  const byName = BY_NAME.get(clean);
  if (byName) return byName.iso639_2;
  return /^[a-z]{3}$/.test(clean) ? clean : null;
}

export function toIso639_2(codeOrName: string): string {
  return parseSubtitleLanguage(codeOrName) ?? 'eng';
}

const EXTRA_ISO1_BY_ISO2: Record<string, string> = {
  fas: 'fa',
  tgl: 'tl',
  msa: 'ms',
  cat: 'ca',
  eus: 'eu',
  glg: 'gl',
  est: 'et',
  lav: 'lv',
  lit: 'lt',
  mkd: 'mk',
  bos: 'bs',
  sqi: 'sq',
  isl: 'is',
  urd: 'ur',
  ben: 'bn',
  tam: 'ta',
  tel: 'te',
  mal: 'ml',
  afr: 'af',
  swa: 'sw',
  uzb: 'uz',
  kaz: 'kk',
  aze: 'az',
  kat: 'ka',
  hye: 'hy',
  bel: 'be',
  cym: 'cy',
  gle: 'ga',
  mlt: 'mt',
  nep: 'ne',
  sin: 'si',
  khm: 'km',
  lao: 'lo',
  mya: 'my',
  mon: 'mn',
  kan: 'kn',
  guj: 'gu',
  mar: 'mr',
  pan: 'pa',
  jav: 'jv',
  sun: 'su',
  som: 'so',
  amh: 'am',
  kur: 'ku',
  pus: 'ps'
};

function getExtraIso1(iso2: string): string | undefined {
  return Object.hasOwn(EXTRA_ISO1_BY_ISO2, iso2) ? EXTRA_ISO1_BY_ISO2[iso2] : undefined;
}

export function toIso639_1(iso639_2: string): string {
  const norm = toIso639_2(iso639_2);
  return BY_ISO2.get(norm)?.iso639_1 ?? getExtraIso1(norm) ?? 'en';
}

export function areSameBaseLanguage(a: string, b: string): boolean {
  const normA = parseSubtitleLanguage(a);
  const normB = parseSubtitleLanguage(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const isoA = BY_ISO2.get(normA)?.iso639_1 ?? getExtraIso1(normA);
  const isoB = BY_ISO2.get(normB)?.iso639_1 ?? getExtraIso1(normB);
  if (!isoA || !isoB) return false;
  return isoA.split('-')[0] === isoB.split('-')[0];
}

export function toSubdlCode(iso639_2: string): string {
  const norm = toIso639_2(iso639_2);
  return BY_ISO2.get(norm)?.subdlCode ?? getExtraIso1(norm)?.toUpperCase() ?? 'EN';
}

export function getLanguageName(code: string): string {
  const norm = toIso639_2(code);
  return BY_ISO2.get(norm)?.name ?? code;
}
