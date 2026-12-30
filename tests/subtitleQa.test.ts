import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { canonicalSubtitleCacheUrl, fetchAndNormalizeSubtitle } from '../src/providers/fetcher';
import { subtitleContentCache } from '../src/cache';
import { metrics } from '../src/metrics';
import {
  checkFpsDriftAgainstReference,
  clearTitleTimingRefs,
  inspectSubtitleSanity,
  inspectTranslationQuality
} from '../src/subtitleQa';

function buildSrt(lines: string[], startOffsetSec = 1, stepSec = 2): string {
  return lines
    .map((text, idx) => {
      const s = startOffsetSec + idx * stepSec;
      const e = s + 1;
      const fmt = (sec: number) => {
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const r = sec % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')},000`;
      };
      return `${idx + 1}\n${fmt(s)} --> ${fmt(e)}\n${text}`;
    })
    .join('\n\n');
}

describe('subtitleQa', () => {
  it('detects wrong_script for Arabic subtitles containing English dialogue', () => {
    const english = Array.from({ length: 12 }, (_, i) => `This is English dialogue line number ${i} for testing`);
    const srt = buildSrt(english);
    const result = inspectSubtitleSanity(srt, { expectedLang: 'ara' });
    expect(result.ok).toBe(false);
    expect(result.issues).toContain('wrong_script');
  });

  it('passes valid Arabic subtitles and flags truncated movies as a warning', () => {
    const arabic = Array.from({ length: 12 }, (_, i) => `هذا نص تجريبي باللغة العربية لاختبار جودة الترجمة ${i}`);
    const srt = buildSrt(arabic);
    const result = inspectSubtitleSanity(srt, { expectedLang: 'ara', isMovie: true });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual(['truncated']);
  });

  it('detects broken timestamps when >20% of cues are inverted', () => {
    const srt = Array.from({ length: 12 }, (_, i) => {
      if (i < 4) {
        return `${i + 1}\n00:00:10,000 --> 00:00:05,000\nInverted cue ${i}`;
      }
      const s = String(i + 10).padStart(2, '0');
      return `${i + 1}\n00:00:${s},000 --> 00:00:${s},500\nValid cue ${i}`;
    }).join('\n\n');
    const result = inspectSubtitleSanity(srt, { expectedLang: 'eng' });
    expect(result.ok).toBe(false);
    expect(result.issues).toContain('broken_timestamps');
  });

  it('rejects mostly untranslated and cue-count-mismatched translations', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `Original English sentence number ${i}`);
    const src = buildSrt(lines);
    const untranslated = buildSrt(lines);
    const badQa = inspectTranslationQuality(src, untranslated, 'eng', 'spa');
    expect(badQa.ok).toBe(false);
    expect(badQa.issues).toContain('mostly_untranslated');

    const shortTr = buildSrt(lines.slice(0, 8).map((_, i) => `Frase en español número ${i}`));
    const mismatchQa = inspectTranslationQuality(src, shortTr, 'eng', 'spa');
    expect(mismatchQa.ok).toBe(false);
    expect(mismatchQa.issues).toContain('cue_count_mismatch');

    const goodTr = buildSrt(lines.map((_, i) => `Frase en español número ${i}`));
    const okQa = inspectTranslationQuality(src, goodTr, 'eng', 'spa');
    expect(okQa.ok).toBe(true);
    expect(okQa.issues).toEqual([]);
  });

  it('deduplicates repeated source lines when measuring unchangedRatio so karaoke layers do not false-fail', () => {
    const dialogueSrc = Array.from({ length: 10 }, (_, i) => `English dialogue line ${i}`);
    const dialogueTr = Array.from({ length: 10 }, (_, i) => `Fala em português ${i}`);
    const romaji = ['tabidatsu yume wo', 'saisho no peeji'];
    const karaokeLayer = Array.from({ length: 20 }, () => 'BA');

    const src = buildSrt([...dialogueSrc, ...romaji, ...karaokeLayer]);
    const tr = buildSrt([...dialogueTr, ...romaji, ...karaokeLayer]);
    const karaokeQa = inspectTranslationQuality(src, tr, 'eng', 'pob');
    expect(karaokeQa.ok).toBe(true);
    expect(karaokeQa.issues).toEqual([]);
    expect(karaokeQa.unchangedRatio).toBeCloseTo(3 / 13, 3);

    // Distinct untranslated lines (e.g. mixed-encoding/mojibake tail) still fail.
    const mojibake = Array.from({ length: 8 }, (_, i) => `ÃÓÑÚö ÅáÇ ÓæÝ ${i}`);
    const corruptSrc = buildSrt([...dialogueSrc, ...mojibake]);
    const corruptTr = buildSrt([...dialogueTr, ...mojibake]);
    const corruptQa = inspectTranslationQuality(corruptSrc, corruptTr, 'eng', 'pob');
    expect(corruptQa.ok).toBe(false);
    expect(corruptQa.issues).toContain('mostly_untranslated');
    expect(corruptQa.unchangedRatio).toBeCloseTo(8 / 18, 3);

    // Partial failure leaving one occurrence of a repeated line unchanged still counts as unchanged.
    const partialSrc = buildSrt([
      ...dialogueSrc,
      'English dialogue line 0',
      'untranslated a',
      'untranslated b',
      'untranslated c',
      'untranslated d'
    ]);
    const partialTr = buildSrt([
      ...dialogueTr,
      'English dialogue line 0',
      'untranslated a',
      'untranslated b',
      'untranslated c',
      'untranslated d'
    ]);
    const partialQa = inspectTranslationQuality(partialSrc, partialTr, 'eng', 'pob');
    expect(partialQa.ok).toBe(false);
    expect(partialQa.issues).toContain('mostly_untranslated');
    expect(partialQa.unchangedRatio).toBeCloseTo(5 / 14, 3);
  });

  describe('checkFpsDriftAgainstReference', () => {
    beforeEach(() => {
      clearTitleTimingRefs();
    });

    function buildTimedSrt(cueCount: number, spanSec: number): string {
      const step = spanSec / Math.max(1, cueCount - 1);
      return Array.from({ length: cueCount }, (_, i) => {
        const s = 60 + i * step;
        const e = s + 2;
        const fmt = (sec: number) => {
          const totalMs = Math.round(sec * 1000);
          const h = Math.floor(totalMs / 3_600_000);
          const m = Math.floor((totalMs % 3_600_000) / 60_000);
          const r = Math.floor((totalMs % 60_000) / 1000);
          const ms = totalMs % 1000;
          return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
        };
        return `${i + 1}\n${fmt(s)} --> ${fmt(e)}\nDialogue cue ${i}`;
      }).join('\n\n');
    }

    it('detects 23.976 vs 25 fps drift against cached reference', () => {
      const ref23976 = buildTimedSrt(80, 5400);
      const drifted25 = buildTimedSrt(80, Math.round(5400 * (23.976 / 25)));
      const matched = buildTimedSrt(80, 5408);

      const first = checkFpsDriftAgainstReference('tt1234567::', 'eng', ref23976);
      expect(first.drifted).toBe(false);

      const drift = checkFpsDriftAgainstReference('tt1234567::', 'por', drifted25);
      expect(drift.drifted).toBe(true);
      expect(drift.referenceLang).toBe('eng');
      expect(drift.ratio).toBeCloseTo(23.976 / 25, 3);

      const ok = checkFpsDriftAgainstReference('tt1234567::', 'spa', matched);
      expect(ok.drifted).toBe(false);
    });

    it('ignores cut differences with large cue count mismatch', () => {
      const ref = buildTimedSrt(100, 5400);
      const shortCut = buildTimedSrt(60, Math.round(5400 * (23.976 / 25)));
      checkFpsDriftAgainstReference('tt7654321::', 'eng', ref);
      const res = checkFpsDriftAgainstReference('tt7654321::', 'por', shortCut);
      expect(res.drifted).toBe(false);
      expect(res.ratio).toBeNull();
    });

    it('upgrades non-English reference when English subtitle arrives', () => {
      const nonEng = buildTimedSrt(80, 5400);
      const eng = buildTimedSrt(80, 5400 * (23.976 / 25));
      checkFpsDriftAgainstReference('tt9999999::', 'por', nonEng);
      const engCheck = checkFpsDriftAgainstReference('tt9999999::', 'eng', eng);
      expect(engCheck.drifted).toBe(true);
      expect(engCheck.referenceLang).toBe('por');

      const followUp = checkFpsDriftAgainstReference('tt9999999::', 'spa', eng);
      expect(followUp.drifted).toBe(false);
      expect(followUp.referenceLang).toBe('eng');
    });
  });

  describe('fetchAndNormalizeSubtitle QA fallback & cache gate', () => {
    beforeEach(() => {
      subtitleContentCache.clear();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('falls back to fb mirror when primary fails wrong_script and caches the good mirror', async () => {
      const englishSrt = buildSrt(
        Array.from({ length: 12 }, (_, i) => `This is English dialogue line number ${i} for testing`)
      );
      const arabicSrt = buildSrt(
        Array.from({ length: 12 }, (_, i) => `هذا نص تجريبي باللغة العربية لاختبار جودة الترجمة ${i}`)
      );

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('bad-primary')) {
          return new Response(englishSrt, { status: 200 });
        }
        return new Response(arabicSrt, { status: 200 });
      });

      const primaryUrl = 'https://sub.wyzie.io/c/abc/id/bad-primary.srt';
      const before = metrics.snapshot().qaRescues.total;
      const result = await fetchAndNormalizeSubtitle({
        u: primaryUrl,
        fb: 'https://subs5.strem.io/good-arabic.srt',
        l: 'ara'
      });

      expect(result).toContain('هذا نص تجريبي');
      expect(subtitleContentCache.get(`sub:${canonicalSubtitleCacheUrl(primaryUrl)}::`)).toContain(
        'هذا نص تجريبي'
      );
      const after = metrics.snapshot().qaRescues;
      expect(after.total).toBe(before + 1);
      expect(after.byProvider.wyzie).toBeGreaterThanOrEqual(1);
      expect(after.byIssue.wrong_script).toBeGreaterThanOrEqual(1);
    });

    it('serves bad SRT without poisoning cache when all candidates fail hard sanity', async () => {
      const englishSrt = buildSrt(
        Array.from({ length: 12 }, (_, i) => `This is English dialogue line number ${i} for testing`)
      );

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(englishSrt, { status: 200 }));

      const result = await fetchAndNormalizeSubtitle({
        u: 'https://example.com/only-bad.srt',
        l: 'ara'
      });

      expect(result).toContain('This is English dialogue');
      expect(subtitleContentCache.get('sub:https://example.com/only-bad.srt::')).toBeUndefined();
    });
  });
});
