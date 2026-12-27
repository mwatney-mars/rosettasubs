import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  cleanSubtitleAdsAndCredits,
  cleanSubtitleAdsAndCreditsWithStats
} from '../src/subtitleCleaner';
import { createApp } from '../src/app';
import { encodeProxyToken } from '../src/config';
import { subtitleContentCache } from '../src/cache';

describe('cleanSubtitleAdsAndCredits', () => {
  afterEach(() => {
    subtitleContentCache.clear();
    vi.restoreAllMocks();
  });

  it('removes site ads, URLs, social promos, and translation credits while keeping dialogue', () => {
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:04,000',
      'Support us and become VIP member to remove all ads',
      '',
      '2',
      '00:00:05,000 --> 00:00:08,000',
      'Legenda por EquipeExemplo',
      't.me/equipeexemplo',
      '',
      '3',
      '00:00:10,000 --> 00:00:13,000',
      'We have to leave right now!',
      'www.opensubtitles.org',
      '',
      '4',
      '00:00:15,000 --> 00:00:18,000',
      'He translated the letter for me yesterday.',
      '',
      '5',
      '00:00:20,000 --> 00:00:23,000',
      'Synced and corrected by JohnDoe',
      '',
      '6',
      '00:00:25,000 --> 00:00:28,000',
      'Wait, do you hear that noise?',
      '',
      '7',
      '00:00:30,000 --> 00:00:33,000',
      'Let us check the hallway.',
      '',
      '8',
      '00:00:35,000 --> 00:00:38,000',
      'Everything is quiet.',
      '',
      '9',
      '00:00:40,000 --> 00:00:43,000',
      'Maybe it was the wind.',
      '',
      '10',
      '00:00:45,000 --> 00:00:48,000',
      'No, look at the door.',
      '',
      '11',
      '00:00:50,000 --> 00:00:53,000',
      'It is wide open.',
      '',
      '12',
      '00:00:55,000 --> 00:00:58,000',
      'Call the police.',
      '',
      '13',
      '00:01:00,000 --> 00:01:03,000',
      'Already on it.',
      '',
      '14',
      '00:01:05,000 --> 00:01:08,000',
      'Stay close to me.',
      '',
      '15',
      '00:01:10,000 --> 00:01:13,000',
      'I am right behind you.',
      '',
      '16',
      '00:01:15,000 --> 00:01:18,000',
      'Check the kitchen first.',
      '',
      '17',
      '00:01:20,000 --> 00:01:23,000',
      'Nobody is there.',
      '',
      '18',
      '00:01:25,000 --> 00:01:28,000',
      'What about upstairs?',
      '',
      '19',
      '00:01:30,000 --> 00:01:33,000',
      'Go carefully.',
      '',
      ...Array.from({ length: 10 }, (_, idx) => {
        const n = 20 + idx;
        const s = 95 + idx * 5;
        return [
          String(n),
          `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000 --> 00:${String(Math.floor((s + 3) / 60)).padStart(2, '0')}:${String((s + 3) % 60).padStart(2, '0')},000`,
          `Normal dialogue line ${n}`,
          ''
        ].join('\n');
      }),
      '30',
      '00:02:35,000 --> 00:02:38,000',
      'Advertise your product or brand here'
    ].join('\n');

    const cleaned = cleanSubtitleAdsAndCredits(srt);
    expect(cleaned).not.toMatch(/become VIP/i);
    expect(cleaned).not.toMatch(/EquipeExemplo/i);
    expect(cleaned).not.toMatch(/opensubtitles/i);
    expect(cleaned).not.toMatch(/JohnDoe/i);
    expect(cleaned).not.toMatch(/Advertise your product/i);
    expect(cleaned).toContain('We have to leave right now!');
    expect(cleaned).toContain('He translated the letter for me yesterday.');
  });

  it('bails out when cleaning would drop more than 15% of a >=20-cue subtitle', () => {
    const cues = Array.from({ length: 20 }, (_, i) => {
      const s = 10 + i * 3;
      const line = i < 5 ? 'Advertise your product or brand here' : `Regular dialogue line ${i}`;
      return `${i + 1}\n00:00:${String(s).padStart(2, '0')},000 --> 00:00:${String(s + 2).padStart(2, '0')},000\n${line}`;
    }).join('\n\n');
    const res = cleanSubtitleAdsAndCreditsWithStats(cues);
    expect(res.srt).toBe(cues);
    expect(res.skippedByGuard).toBe(true);
    expect(res.removedCues).toBe(0);
    expect(res.removedLines).toBe(0);
  });

  it('cleans /sub responses by default and skips cleaning when ca=0', async () => {
    const rawSrt = [
      '1',
      '00:00:01,000 --> 00:00:04,000',
      'Advertise your product or brand here',
      '',
      '2',
      '00:00:05,000 --> 00:00:08,000',
      'Hello world dialogue line'
    ].join('\n');

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(rawSrt, { status: 200 })
    );

    const app = createApp({ enablePrewarm: false });
    const defaultToken = encodeProxyToken({ u: 'https://example.com/ad.srt', l: 'eng' });
    const cleanRes = await request(app).get(`/sub/${defaultToken}.srt`);
    expect(cleanRes.status).toBe(200);
    expect(cleanRes.text).toContain('Hello world dialogue line');
    expect(cleanRes.text).not.toMatch(/Advertise your product/i);

    const rawToken = encodeProxyToken({ u: 'https://example.com/ad.srt', l: 'eng', ca: 0 });
    const rawRes = await request(app).get(`/sub/${rawToken}.srt`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.text).toMatch(/Advertise your product/i);
  });

  it('strips multilingual OpenSubtitles VIP ads, insubs.com, and Resync 720p credits', () => {
    const lines = [
      'Anuncie seu produto ou marca aqui',
      'Contribua tornando-se um usuário VIP e remova todos os anúncios',
      'www.insubs.com',
      'Resync 720p: deathmetal',
      'Anuncia tu producto o marca aquí',
      'Annoncez votre produit ou marque ici',
      'Werbe dein Produkt oder deine Marke hier',
      'أعلن عن منتجك أو علامتك التجارية هنا',
      'Рекламируйте ваш продукт или бренд здесь',
      'Tradução: arthurjpb',
      'www.SUBTITULOS.es',
      '-=www.ydy.com/bbs=-',
      'https://subtitrari-noi.ro/',
      'Resync for WEB-DL by lost0ne',
      '\u202bترجمة "علي بدر"\u202c',
      'sincronización y corrección mediante f1nc0 resincronización por Metal Warrior | addic7ed.com'
    ];
    for (const line of lines) {
      const srt = `1\n00:00:01,000 --> 00:00:04,000\n${line}\n\n2\n00:00:05,000 --> 00:00:08,000\nReal dialogue kept`;
      const cleaned = cleanSubtitleAdsAndCredits(srt);
      expect(cleaned).not.toContain(line);
      expect(cleaned).toContain('Real dialogue kept');
    }
  });
});
