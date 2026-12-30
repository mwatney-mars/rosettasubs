import { parseSrt, srtTimeToMs } from './subtitleConverter';
import { TTLCache } from './cache';
import { areSameBaseLanguage } from './languages';

export type SubtitleQaIssue =
  | 'empty'
  | 'broken_timestamps'
  | 'truncated'
  | 'wrong_script'
  | 'fps_drift'
  | 'cue_count_mismatch'
  | 'mostly_untranslated';

export interface FpsDriftResult {
  drifted: boolean;
  ratio: number | null;
  referenceLang: string | null;
}

interface SubtitleTimingSignature {
  lang: string;
  cueCount: number;
  p10StartMs: number;
  p90StartMs: number;
  robustSpanMs: number;
}

export interface SubtitleSanityResult {
  ok: boolean;
  issues: SubtitleQaIssue[];
  cueCount: number;
  lastEndMs: number;
  brokenTimestamps: number;
  scriptMatchRatio: number | null;
}

export interface TranslationQaResult {
  ok: boolean;
  issues: SubtitleQaIssue[];
  cueCount: number;
  unchangedRatio: number;
}

const NON_LATIN_SCRIPT_PATTERNS: Record<string, RegExp> = {
  ara: /\p{Script=Arabic}/u,
  fas: /\p{Script=Arabic}/u,
  urd: /\p{Script=Arabic}/u,
  heb: /\p{Script=Hebrew}/u,
  rus: /\p{Script=Cyrillic}/u,
  ukr: /\p{Script=Cyrillic}/u,
  bul: /\p{Script=Cyrillic}/u,
  bel: /\p{Script=Cyrillic}/u,
  srp: /\p{Script=Cyrillic}/u,
  mkd: /\p{Script=Cyrillic}/u,
  ell: /\p{Script=Greek}/u,
  jpn: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
  kor: /[\p{Script=Hangul}\p{Script=Han}]/u,
  chi: /\p{Script=Han}/u,
  zho: /\p{Script=Han}/u,
  hin: /\p{Script=Devanagari}/u,
  tha: /\p{Script=Thai}/u
};

const LATIN_LETTER_RE = /\p{Script=Latin}/u;
const ANY_LETTER_RE = /\p{L}/u;
const HTML_TAG_RE = /<[^>]+>/g;

const MIN_LETTERS_FOR_SCRIPT_CHECK = 120;
const MIN_TARGET_SCRIPT_RATIO = 0.25;
const MIN_LATIN_DOMINANCE_RATIO = 0.6;
const MAX_BROKEN_TIMESTAMP_RATIO = 0.2;
const MIN_CUES_FOR_BROKEN_TS = 10;
const TRUNCATED_MOVIE_MAX_CUES = 80;
const TRUNCATED_MOVIE_MAX_END_MS = 35 * 60_000;
const MAX_UNCHANGED_RATIO = 0.35;
const MIN_ALPHA_CUES_FOR_UNTRANSLATED = 10;
const MIN_CUES_FOR_FPS_REF = 50;
const MIN_SPAN_MS_FOR_FPS_REF = 10 * 60_000;
const FPS_REF_TTL_MS = 24 * 60 * 60 * 1000;
const FPS_REF_MAX_ENTRIES = 5_000;
const FPS_RATIO_LOW_MIN = 0.954;
const FPS_RATIO_LOW_MAX = 0.965;
const FPS_RATIO_HIGH_MIN = 1.036;
const FPS_RATIO_HIGH_MAX = 1.048;
const FPS_COUNT_RATIO_MIN = 0.75;
const FPS_COUNT_RATIO_MAX = 1.35;

const titleTimingRefs = new TTLCache<SubtitleTimingSignature>(FPS_REF_TTL_MS, FPS_REF_MAX_ENTRIES);

export function clearTitleTimingRefs(): void {
  titleTimingRefs.clear();
}

function isFpsMismatchRatio(ratio: number): boolean {
  return (
    (ratio >= FPS_RATIO_LOW_MIN && ratio <= FPS_RATIO_LOW_MAX) ||
    (ratio >= FPS_RATIO_HIGH_MIN && ratio <= FPS_RATIO_HIGH_MAX)
  );
}

function computeTimingSignature(
  srtContent: string,
  lang: string
): SubtitleTimingSignature | null {
  const cues = parseSrt(srtContent);
  if (cues.length < MIN_CUES_FOR_FPS_REF) return null;

  const starts: number[] = [];
  for (const cue of cues) {
    const startMs = srtTimeToMs(cue.startTime);
    const endMs = srtTimeToMs(cue.endTime);
    if (startMs >= 0 && endMs > startMs) {
      starts.push(startMs);
    }
  }
  if (starts.length < MIN_CUES_FOR_FPS_REF) return null;

  starts.sort((a, b) => a - b);
  const p10StartMs = starts[Math.floor((starts.length - 1) * 0.1)];
  const p90StartMs = starts[Math.floor((starts.length - 1) * 0.9)];
  const robustSpanMs = p90StartMs - p10StartMs;
  if (robustSpanMs < MIN_SPAN_MS_FOR_FPS_REF) return null;

  return {
    lang,
    cueCount: starts.length,
    p10StartMs,
    p90StartMs,
    robustSpanMs
  };
}

export function checkFpsDriftAgainstReference(
  titleKey: string | undefined,
  lang: string | undefined,
  srtContent: string
): FpsDriftResult {
  if (!titleKey) {
    return { drifted: false, ratio: null, referenceLang: null };
  }
  const normLang = (lang || '').trim().toLowerCase();
  const sig = computeTimingSignature(srtContent, normLang);
  if (!sig) {
    return { drifted: false, ratio: null, referenceLang: null };
  }

  const ref = titleTimingRefs.get(titleKey);
  if (!ref) {
    titleTimingRefs.set(titleKey, sig);
    return { drifted: false, ratio: null, referenceLang: null };
  }

  const countRatio = sig.cueCount / ref.cueCount;
  if (countRatio < FPS_COUNT_RATIO_MIN || countRatio > FPS_COUNT_RATIO_MAX) {
    return { drifted: false, ratio: null, referenceLang: ref.lang };
  }

  const spanRatio = sig.robustSpanMs / ref.robustSpanMs;
  const drifted = isFpsMismatchRatio(spanRatio);

  if (normLang === 'eng' && ref.lang !== 'eng') {
    titleTimingRefs.set(titleKey, sig);
  }

  return {
    drifted,
    ratio: Math.round(spanRatio * 10000) / 10000,
    referenceLang: ref.lang
  };
}

function stripMarkup(text: string): string {
  return text.replace(HTML_TAG_RE, '').trim();
}

function measureScriptRatios(
  plainText: string,
  expectedLang?: string
): { matchRatio: number | null; wrongScript: boolean } {
  const code = expectedLang?.trim().toLowerCase();
  const scriptRe = code ? NON_LATIN_SCRIPT_PATTERNS[code] : undefined;
  if (!scriptRe) {
    return { matchRatio: null, wrongScript: false };
  }

  let totalLetters = 0;
  let scriptLetters = 0;
  let latinLetters = 0;
  for (const ch of plainText) {
    if (!ANY_LETTER_RE.test(ch)) continue;
    totalLetters++;
    if (scriptRe.test(ch)) scriptLetters++;
    else if (LATIN_LETTER_RE.test(ch)) latinLetters++;
  }

  if (totalLetters < MIN_LETTERS_FOR_SCRIPT_CHECK) {
    return { matchRatio: null, wrongScript: false };
  }

  const matchRatio = Math.round((scriptLetters / totalLetters) * 1000) / 1000;
  const latinRatio = latinLetters / totalLetters;
  const wrongScript =
    matchRatio < MIN_TARGET_SCRIPT_RATIO && latinRatio >= MIN_LATIN_DOMINANCE_RATIO;
  return { matchRatio, wrongScript };
}

export function inspectSubtitleSanity(
  srtContent: string,
  opts?: { expectedLang?: string; isMovie?: boolean }
): SubtitleSanityResult {
  const cues = parseSrt(srtContent);
  if (cues.length === 0) {
    return {
      ok: false,
      issues: ['empty'],
      cueCount: 0,
      lastEndMs: 0,
      brokenTimestamps: 0,
      scriptMatchRatio: null
    };
  }

  let brokenTimestamps = 0;
  let prevStartMs = -1;
  let lastEndMs = 0;
  const textParts: string[] = [];

  for (const cue of cues) {
    const startMs = srtTimeToMs(cue.startTime);
    const endMs = srtTimeToMs(cue.endTime);
    if (startMs >= endMs || (prevStartMs >= 0 && startMs < prevStartMs - 1_000)) {
      brokenTimestamps++;
    }
    if (startMs > prevStartMs) prevStartMs = startMs;
    if (endMs > lastEndMs) lastEndMs = endMs;
    textParts.push(stripMarkup(cue.text));
  }

  const issues: SubtitleQaIssue[] = [];
  if (
    cues.length >= MIN_CUES_FOR_BROKEN_TS &&
    brokenTimestamps / cues.length > MAX_BROKEN_TIMESTAMP_RATIO
  ) {
    issues.push('broken_timestamps');
  }

  if (
    opts?.isMovie &&
    cues.length < TRUNCATED_MOVIE_MAX_CUES &&
    lastEndMs < TRUNCATED_MOVIE_MAX_END_MS
  ) {
    issues.push('truncated');
  }

  const { matchRatio, wrongScript } = measureScriptRatios(
    textParts.join(' '),
    opts?.expectedLang
  );
  if (wrongScript) {
    issues.push('wrong_script');
  }

  const hardFail = issues.includes('broken_timestamps') || issues.includes('wrong_script');
  return {
    ok: !hardFail,
    issues,
    cueCount: cues.length,
    lastEndMs,
    brokenTimestamps,
    scriptMatchRatio: matchRatio
  };
}

export function inspectTranslationQuality(
  sourceSrt: string,
  translatedSrt: string,
  fromLang: string,
  toLang: string
): TranslationQaResult {
  const sourceCues = parseSrt(sourceSrt);
  const translatedCues = parseSrt(translatedSrt);
  if (translatedCues.length === 0) {
    return {
      ok: false,
      issues: ['empty'],
      cueCount: 0,
      unchangedRatio: 0
    };
  }

  const issues: SubtitleQaIssue[] = [];
  const maxAllowedDiff = Math.max(1, Math.floor(sourceCues.length * 0.05));
  if (Math.abs(translatedCues.length - sourceCues.length) > maxAllowedDiff) {
    issues.push('cue_count_mismatch');
  }

  const unchangedBySrcText = new Map<string, boolean>();
  const compareLen = Math.min(sourceCues.length, translatedCues.length);
  const normFrom = fromLang.trim().toLowerCase();
  const normTo = toLang.trim().toLowerCase();

  if (!areSameBaseLanguage(normFrom, normTo)) {
    for (let i = 0; i < compareLen; i++) {
      const srcPlain = stripMarkup(sourceCues[i].text).toLowerCase();
      if (!ANY_LETTER_RE.test(srcPlain)) continue;
      const trPlain = stripMarkup(translatedCues[i].text).toLowerCase();
      const isUnchanged = srcPlain === trPlain;
      const prev = unchangedBySrcText.get(srcPlain);
      if (prev === undefined || (!prev && isUnchanged)) {
        unchangedBySrcText.set(srcPlain, isUnchanged);
      }
    }
  }

  const alphaCompared = unchangedBySrcText.size;
  let unchanged = 0;
  for (const isUnchanged of unchangedBySrcText.values()) {
    if (isUnchanged) unchanged++;
  }

  const unchangedRatio =
    alphaCompared > 0 ? Math.round((unchanged / alphaCompared) * 1000) / 1000 : 0;
  if (alphaCompared >= MIN_ALPHA_CUES_FOR_UNTRANSLATED && unchangedRatio > MAX_UNCHANGED_RATIO) {
    issues.push('mostly_untranslated');
  }

  const sanity = inspectSubtitleSanity(translatedSrt, { expectedLang: toLang });
  if (sanity.issues.includes('wrong_script')) {
    issues.push('wrong_script');
  }

  return {
    ok: issues.length === 0,
    issues,
    cueCount: translatedCues.length,
    unchangedRatio
  };
}
