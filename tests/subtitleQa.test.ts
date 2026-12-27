import { describe, it, expect } from 'vitest';
import { inspectSubtitleSanity, inspectTranslationQuality } from '../src/subtitleQa';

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
});
