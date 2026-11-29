export type ProviderName = 'wyzie' | 'opensubtitles' | 'subdl';

export type AIProviderName = 'gemini' | 'openai';

export type AIMode = 'fallback' | 'always' | 'off';

export interface AddonConfig {
  languages: string[]; // ISO 639-2 three-letter codes (e.g. ['eng', 'spa'])
  providers: ProviderName[];
  openSubtitlesApiKey?: string;
  subdlApiKey?: string;
  aiProvider: AIProviderName;
  aiApiKey?: string;
  aiModel?: string;
  aiBaseUrl?: string;
  aiMode: AIMode;
  proxySubtitles: boolean;
  includeHearingImpaired: boolean;
  dualSubtitles: boolean;
  dualSubtitlesNativeLang: string;
  dualSubtitlesAnnotate?: boolean;
}

export interface StremioSubtitle {
  id: string;
  url: string;
  lang: string;
  label?: string;
}

export interface StremioSubtitlesResponse {
  subtitles: StremioSubtitle[];
  cacheMaxAge?: number;
  staleRevalidate?: number;
  staleError?: number;
}

export interface SubtitleQuery {
  type: 'movie' | 'series' | string;
  imdbId: string;
  season?: number;
  episode?: number;
  videoHash?: string;
  videoSize?: number;
  filename?: string;
  languages: string[]; // ISO 639-2 codes
}

export interface RawSubtitleResult {
  id: string;
  provider: ProviderName | 'ai';
  downloadUrl: string; // HTTP(S) URL or internal scheme like os://<file_id>:<api_key_hash>
  lang: string; // ISO 639-2 code for Stremio
  originalLang?: string; // Original ISO 639-2 code before por<->pob fallback grouping
  iso639_1: string; // ISO 639-1 code
  format: 'srt' | 'vtt' | 'ass' | 'sub' | 'zip';
  encoding?: string;
  releaseName?: string;
  hearingImpaired?: boolean;
  hashMatch?: boolean;
  score: number;
}

export interface SrtCue {
  index: number;
  startTime: string;
  endTime: string;
  text: string;
}

export interface ProxyTokenPayload {
  u: string; // upstream URL or os://<fileId>
  f?: 'srt' | 'vtt' | 'ass' | 'sub' | 'zip';
  e?: string; // encoding hint
  osKey?: string; // OpenSubtitles API key if needed for lazy download
  fb?: string; // fallback direct URL if os:// quota is exhausted
  fbf?: 'srt' | 'vtt' | 'ass' | 'sub' | 'zip'; // fallback format hint
  fbs?: Array<{ u: string; f?: 'srt' | 'vtt' | 'ass' | 'sub' | 'zip' }>; // additional fallback URLs
  id?: string; // imdbId for last-resort SubDL rescue on HTTP 469
  l?: string; // ISO 639-2 language code for last-resort SubDL rescue
  ep?: number; // episode number hint for zip extraction
  se?: number; // season number hint for zip extraction
}

export interface TranslateTokenPayload {
  src: ProxyTokenPayload;
  fromLang: string;
  toLang: string;
  aiProvider: AIProviderName;
  aiApiKey?: string;
  aiModel?: string;
  aiBaseUrl?: string;
}

export interface DualTokenPayload {
  primary?: ProxyTokenPayload;
  secondary?: ProxyTokenPayload;
  primaryLang: string;
  secondaryLang: string;
  annotate?: boolean;
  aiProvider?: AIProviderName;
  aiApiKey?: string;
  aiModel?: string;
  aiBaseUrl?: string;
}
