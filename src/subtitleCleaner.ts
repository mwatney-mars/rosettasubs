import { parseSrt, serializeSrt, srtTimeToMs } from './subtitleConverter';

const HTML_TAG_RE = /<[^>]+>/g;
const EDGE_CUES_WINDOW = 6;
const EDGE_START_MS = 60_000;
const EDGE_END_MS = 120_000;
const MAX_REMOVAL_RATIO = 0.15;
const MIN_CUES_FOR_RATIO_GUARD = 20;

const KNOWN_SITE_OR_AD_RE =
  /(?:opensubtitles\.(?:org|com)|subscene\.com|subdl\.com|addic7ed\.com|podnapisi\.net|yifysubtitles\.\w+|yts-subs\.\w+|subtitlecat\.com|subf2m\.co|titlovi\.com|tvsubtitles\.net|kitsunekko\.net|legendas\.tv|legendasdivx\.\w+|subtitulamos\.tv|tusubtitulo\.com|subdivx\.com|argenteam\.net|osdb\.link\/|advertise your product or brand here|become a vip member|support us and become vip|remove all ads|rate this subtitle|please rate this subtitle|download .* subtitles?|downloaded from\s+(?:www\.|https?:\/\/|[a-z0-9-]+\.[a-z]{2,})|enjoy the (?:movie|show|episode)\s*!?\s*(?:www\.|https?:\/\/|@))/i;

const EXPLICIT_CREDIT_RE =
  /^(?:[-–—*•♪\s]*)(?:sync(?:ed)?\s*(?:and|&|\+)\s*correct(?:ions?|ed)?\s*by|re-?sync(?:ed)?\s*(?:by|:)|sync\s+by|ripped\s+by|encoded\s+by|uploaded\s+by|ocr\s*(?:by|:)|transcript\s+by|subtitles?\s*(?:by|from|courtesy\s+of|brought\s+to\s+you\s+by|:)|captions?\s*(?:by|from|:)|translated\s+by|subtitle\s+translation\s+by|legenda(?:s)?\s*(?:por|by|feita\s+por|criada\s+por|traduzida\s+por|:)|tradu[cç][aã]o\s*(?:e\s*(?:revis[aã]o|sincronia)|por|by|:)|revis[aã]o\s*(?:e\s*sincronia|por|:)|sincronia\s*(?:e\s*(?:revis[aã]o|tradu[cç][aã]o)|por|:)|equipe\s+[a-z0-9._-]+|sous-?titres\s+par|traduction\s*(?:par|:)|traducción\s*(?:y\s*sincronización|por|:)|subtitulado\s+por|sincronización\s+por|übersetzt\s+von|untertitel\s+von|traduzione\s+a\s+cura\s+di|sottotitoli\s+a\s+cura\s+di|çeviri\s*:|altyazı\s*:|перевод(?:\s+и\s+озвучка)?\s*:|субтитры\s*:|ترجمة\s*(?:وتعديل|وإعداد|:)|تعديل\s+ومزامنة|תרגום\s*:|συγχρονισμός\s*:|subtitrare(?:a)?\s*(?:de|:))/i;

const PURE_URL_LINE_RE =
  /^(?:https?:\/\/|www\.)\S+$/i;

const SOCIAL_PROMO_RE =
  /(?:t\.me\/|telegram\.me\/|discord\.gg\/|instagram\.com\/|facebook\.com\/|twitter\.com\/|x\.com\/|patreon\.com\/|ko-fi\.com\/|buymeacoffee\.com\/)/i;

const EDGE_PROMO_RE =
  /(?:follow\s+us\s+(?:on|at)|join\s+our\s+(?:telegram|discord|channel|group)|support\s+(?:us|the\s+team|our\s+team)|sigam?-?nos|nos\s+siga|entre\s+no\s+(?:nosso\s+)?(?:telegram|discord|grupo)|apoie\s+a\s+equipe|aproveite\s+o\s+filme|bom\s+filme\s*!?\s*$|visite\s+(?:nosso|o)\s+site|visit\s+our\s+website|@[\w.]{3,}\s*$|#[\w]{3,}\s*$)/i;

function stripTags(text: string): string {
  return text.replace(HTML_TAG_RE, '').replace(/\u00a0/g, ' ').trim();
}

function isAdOrCreditLine(plainLine: string, isEdgeCue: boolean): boolean {
  const clean = plainLine.trim();
  if (!clean) return false;
  if (KNOWN_SITE_OR_AD_RE.test(clean)) return true;
  if (PURE_URL_LINE_RE.test(clean)) return true;
  if (SOCIAL_PROMO_RE.test(clean)) return true;
  if (EXPLICIT_CREDIT_RE.test(clean)) return true;
  if (isEdgeCue && EDGE_PROMO_RE.test(clean)) return true;
  return false;
}

export interface AdCleanResult {
  srt: string;
  removedCues: number;
  removedLines: number;
  skippedByGuard: boolean;
}

export function cleanSubtitleAdsAndCreditsWithStats(srtContent: string): AdCleanResult {
  if (!srtContent || !srtContent.trim()) {
    return { srt: srtContent, removedCues: 0, removedLines: 0, skippedByGuard: false };
  }
  const cues = parseSrt(srtContent);
  if (cues.length === 0) {
    return { srt: srtContent, removedCues: 0, removedLines: 0, skippedByGuard: false };
  }

  const lastEndMs = cues.reduce((max, cue) => Math.max(max, srtTimeToMs(cue.endTime)), 0);
  const cleanedCues = [];
  let removedCues = 0;
  let removedLines = 0;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const startMs = srtTimeToMs(cue.startTime);
    const endMs = srtTimeToMs(cue.endTime);
    const isEdgeCue =
      i < EDGE_CUES_WINDOW ||
      i >= cues.length - EDGE_CUES_WINDOW ||
      (startMs >= 0 && startMs <= EDGE_START_MS) ||
      (lastEndMs > 0 && endMs >= lastEndMs - EDGE_END_MS);

    const rawLines = cue.text.split(/\r?\n/);
    const keptLines: string[] = [];
    for (const line of rawLines) {
      const plain = stripTags(line);
      if (plain && isAdOrCreditLine(plain, isEdgeCue)) {
        removedLines++;
        continue;
      }
      keptLines.push(line);
    }

    const joined = keptLines.join('\n').trim();
    if (!joined || !stripTags(joined)) {
      removedCues++;
      continue;
    }

    cleanedCues.push({
      index: cleanedCues.length + 1,
      startTime: cue.startTime,
      endTime: cue.endTime,
      text: joined
    });
  }

  // Safety guard: never drop a large share of a normal subtitle
  if (
    cleanedCues.length === 0 ||
    (cues.length >= MIN_CUES_FOR_RATIO_GUARD && removedCues / cues.length > MAX_REMOVAL_RATIO)
  ) {
    return {
      srt: srtContent,
      removedCues: 0,
      removedLines: 0,
      skippedByGuard: removedLines > 0
    };
  }

  if (removedCues === 0 && cleanedCues.every((c, idx) => c.text === cues[idx].text)) {
    return { srt: srtContent, removedCues: 0, removedLines: 0, skippedByGuard: false };
  }

  return {
    srt: serializeSrt(cleanedCues),
    removedCues,
    removedLines,
    skippedByGuard: false
  };
}

export function cleanSubtitleAdsAndCredits(srtContent: string): string {
  return cleanSubtitleAdsAndCreditsWithStats(srtContent).srt;
}
