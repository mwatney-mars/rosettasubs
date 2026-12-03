import { AIProviderName, SrtCue } from '../types';
import { getLanguageName, toIso639_1 } from '../languages';
import { normalizeToSrt, parseSrt, serializeSrt } from '../subtitleConverter';
import { subtitleContentCache } from '../cache';
import { metrics } from '../metrics';

const LLM_REQUEST_TIMEOUT_MS = 18_000;

export interface TranslateOptions {
  srtContent: string;
  fromLang: string;
  toLang: string;
  aiProvider: AIProviderName;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  batchSize?: number;
}

export interface MultimodalTranscribeOptions {
  mediaBase64: string;
  mimeType: string;
  targetLang: string;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

interface CueBatchItem {
  i: number;
  t: string;
}

function normalizeGeminiModelName(rawModel?: string): string {
  const cleaned = (rawModel || '')
    .trim()
    .replace(/^(?:publishers\/google\/)?models\//i, '');
  if (
    !cleaned ||
    cleaned === 'gemini-2.0-flash' ||
    cleaned === 'gemini-2.0-flash-exp' ||
    cleaned === 'gemini-1.5-flash' ||
    cleaned.startsWith('gpt-')
  ) {
    return 'gemini-2.5-flash';
  }
  return cleaned;
}

function resolveEffectiveProvider(
  requested: AIProviderName,
  apiKey: string,
  baseUrl?: string
): AIProviderName {
  if (!baseUrl) {
    const trimmed = apiKey.trim();
    if (trimmed.startsWith('AIza') || trimmed.startsWith('AQ.')) {
      return 'gemini';
    }
    if (trimmed.startsWith('sk-')) {
      return 'openai';
    }
  }
  return requested;
}

const geminiModelCooldowns = new Map<string, number>();

function getModelCooldownKey(apiKey: string, model: string): string {
  return `${apiKey.slice(-10)}:${model}`;
}

function isModelOnCooldown(apiKey: string, model: string): boolean {
  const until = geminiModelCooldowns.get(getModelCooldownKey(apiKey, model));
  if (!until) return false;
  if (Date.now() >= until) {
    geminiModelCooldowns.delete(getModelCooldownKey(apiKey, model));
    return false;
  }
  return true;
}

function setModelCooldown(apiKey: string, model: string, durationMs: number): void {
  geminiModelCooldowns.set(getModelCooldownKey(apiKey, model), Date.now() + durationMs);
}

export function clearModelCooldowns(): void {
  geminiModelCooldowns.clear();
}

async function callGeminiEndpoint(
  prompt: string,
  apiKey: string,
  model: string,
  baseUrl: string
): Promise<Response> {
  const cleanModel = normalizeGeminiModelName(model);
  const url = `${baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig: Record<string, unknown> = {
    temperature: 0.1,
    maxOutputTokens: 65536,
    responseMimeType: 'application/json'
  };
  if (cleanModel.includes('2.5')) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig
      }),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiJson(
  prompt: string,
  apiKey: string,
  model = 'gemini-2.5-flash',
  baseUrl?: string
): Promise<string> {
  const primaryModel = normalizeGeminiModelName(model);
  const allCandidates = Array.from(
    new Set([
      primaryModel,
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-3.8-flash',
      'gemini-flash-lite-latest',
      'gemini-flash-latest'
    ])
  );
  const readyModels = allCandidates.filter((m) => !isModelOnCooldown(apiKey, m));
  if (readyModels.length === 0) {
    throw new Error('Gemini API error (429): All candidate models are currently on cooldown');
  }

  const baseUrls = baseUrl
    ? [baseUrl]
    : apiKey.startsWith('AQ.')
      ? [
          'https://aiplatform.googleapis.com/v1/publishers/google',
          'https://generativelanguage.googleapis.com/v1beta'
        ]
      : ['https://generativelanguage.googleapis.com/v1beta'];

  let lastStatus = 500;
  let lastErrText = '';

  for (const bUrl of baseUrls) {
    for (const candidateModel of readyModels) {
      if (isModelOnCooldown(apiKey, candidateModel)) {
        continue;
      }
      let res: Response;
      try {
        res = await callGeminiEndpoint(prompt, apiKey, candidateModel, bUrl);
      } catch (netErr) {
        lastStatus = 503;
        lastErrText = netErr instanceof Error ? netErr.message : String(netErr);
        setModelCooldown(apiKey, candidateModel, 30_000);
        continue;
      }

      if (res.ok) {
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        return data.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
      }
      lastStatus = res.status;
      lastErrText = await res.text().catch(() => '');

      if (res.status === 400 && lastErrText.includes('API_KEY_INVALID')) {
        break;
      }
      if (res.status === 404 || res.status === 400) {
        setModelCooldown(apiKey, candidateModel, 3600_000);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        setModelCooldown(apiKey, candidateModel, 120_000);
        continue;
      }
      // 401 / 403 invalid key or permission error on this baseUrl -> stop trying models on this baseUrl
      break;
    }
  }

  throw new Error(`Gemini API error (${lastStatus}): ${lastErrText.slice(0, 800)}`);
}

async function callOpenAiJson(
  prompt: string,
  apiKey: string,
  model = 'gpt-4o-mini',
  baseUrl = 'https://api.openai.com/v1'
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              'You are a professional subtitle translator. Always respond with valid JSON only.'
          },
          { role: 'user', content: prompt }
        ]
      }),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content || '[]';
}

function parseJsonBatchResponse(rawText: string): CueBatchItem[] {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as CueBatchItem[];
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      'items' in parsed &&
      Array.isArray((parsed as { items: unknown }).items)
    ) {
      return (parsed as { items: CueBatchItem[] }).items;
    }
  } catch {
    const recovered: CueBatchItem[] = [];
    const itemRe = /\{\s*"i"\s*:\s*(\d+)\s*,\s*"t"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
    let match: RegExpExecArray | null;
    while ((match = itemRe.exec(cleaned)) !== null) {
      try {
        recovered.push({
          i: Number(match[1]),
          t: JSON.parse(`"${match[2]}"`) as string
        });
      } catch {
        // ignore unparseable cue fragment
      }
    }
    if (recovered.length > 0) {
      return recovered;
    }
  }
  return [];
}

async function translateBatchViaGoogleFree(
  batch: SrtCue[],
  fromLang: string,
  toLang: string
): Promise<Map<number, string>> {
  const sl = toIso639_1(fromLang);
  const tl = toIso639_1(toLang);
  const chunkSize = 150;
  const map = new Map<number, string>();

  const chunks: SrtCue[][] = [];
  for (let i = 0; i < batch.length; i += chunkSize) {
    chunks.push(batch.slice(i, i + chunkSize));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      const body = new URLSearchParams();
      for (const cue of chunk) {
        body.append('q', cue.text);
      }
      const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          },
          body: body.toString(),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        throw new Error(`Fallback translation HTTP ${res.status}`);
      }
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || data.length === 0) {
        throw new Error('Invalid fallback translation payload');
      }
      for (let j = 0; j < chunk.length && j < data.length; j++) {
        const item = data[j];
        const translated =
          typeof item === 'string'
            ? item
            : Array.isArray(item) && typeof item[0] === 'string'
              ? item[0]
              : '';
        if (translated.trim()) {
          map.set(chunk[j].index, translated);
        }
      }
    })
  );

  if (map.size === 0 && batch.length > 0) {
    throw new Error('Fallback translation returned empty output');
  }
  return map;
}

async function translateBatch(
  batch: SrtCue[],
  fromLangName: string,
  toLangName: string,
  options: TranslateOptions
): Promise<Map<number, string>> {
  const payload: CueBatchItem[] = batch.map((c) => ({ i: c.index, t: c.text }));
  const prompt = [
    `Translate the following subtitle dialogue lines from ${fromLangName} to ${toLangName}.`,
    'Preserve line breaks (\\n), speaker tags, italics tags (<i>...</i>), and natural conversational tone.',
    'Return ONLY a JSON array of objects with the exact same "i" (index) and translated "t" (text):',
    '[{"i": 1, "t": "..."}]',
    '',
    JSON.stringify(payload)
  ].join('\n');

  const apiKey =
    options.apiKey ||
    (options.aiProvider === 'openai'
      ? process.env.OPENAI_API_KEY
      : process.env.GEMINI_API_KEY);

  if (!apiKey) {
    const t0 = Date.now();
    try {
      const res = await translateBatchViaGoogleFree(batch, options.fromLang, options.toLang);
      metrics.recordTranslation('freeBuiltIn', Date.now() - t0, false);
      return res;
    } catch (err) {
      metrics.recordTranslation('freeBuiltIn', Date.now() - t0, true);
      throw err;
    }
  }

  const effectiveProvider = resolveEffectiveProvider(
    options.aiProvider,
    apiKey,
    options.baseUrl
  );
  const byokEngine = effectiveProvider === 'openai' ? 'openaiByok' : 'geminiByok';
  const t0 = Date.now();

  try {
    const rawJson =
      effectiveProvider === 'openai'
        ? await callOpenAiJson(
            prompt,
            apiKey,
            options.model && !options.model.startsWith('gemini-') ? options.model : 'gpt-4o-mini',
            options.baseUrl || 'https://api.openai.com/v1'
          )
        : await callGeminiJson(
            prompt,
            apiKey,
            options.model || 'gemini-2.5-flash',
            options.baseUrl
          );

    const items = parseJsonBatchResponse(rawJson);
    const map = new Map<number, string>();
    for (const item of items) {
      if (typeof item.i === 'number' && typeof item.t === 'string') {
        map.set(item.i, item.t);
      }
    }
    if (map.size > 0) {
      metrics.recordTranslation(byokEngine, Date.now() - t0, false);
      return map;
    }
    throw new Error('AI translation returned empty JSON batch');
  } catch (aiErr) {
    const fbT0 = Date.now();
    try {
      const res = await translateBatchViaGoogleFree(batch, options.fromLang, options.toLang);
      metrics.recordTranslation('quotaFallback', Date.now() - fbT0, false);
      return res;
    } catch {
      // Rethrow original AI error if free fallback also fails
    }
    metrics.recordTranslation(byokEngine, Date.now() - t0, true);
    throw aiErr;
  }
}

export async function translateSrtContent(options: TranslateOptions): Promise<string> {
  const cues = parseSrt(options.srtContent);
  if (cues.length === 0) return options.srtContent;

  const uniqueCues: SrtCue[] = [];
  const repByText = new Map<string, number>();
  const cueGroupByRepIndex = new Map<number, number[]>();

  for (const cue of cues) {
    const plain = cue.text.replace(/<[^>]+>/g, '');
    if (!/\p{L}/u.test(plain)) {
      continue;
    }
    const existingRep = repByText.get(cue.text);
    if (existingRep !== undefined) {
      cueGroupByRepIndex.get(existingRep)!.push(cue.index);
    } else {
      repByText.set(cue.text, cue.index);
      cueGroupByRepIndex.set(cue.index, [cue.index]);
      uniqueCues.push(cue);
    }
  }

  if (uniqueCues.length === 0) return serializeSrt(cues);

  const fromName = getLanguageName(options.fromLang);
  const toName = getLanguageName(options.toLang);
  const hasApiKey = Boolean(
    options.apiKey ||
      (options.aiProvider === 'openai'
        ? process.env.OPENAI_API_KEY
        : process.env.GEMINI_API_KEY)
  );
  const batchSize = options.batchSize ?? (hasApiKey ? 120 : 150);

  const batches: SrtCue[][] = [];
  for (let i = 0; i < uniqueCues.length; i += batchSize) {
    batches.push(uniqueCues.slice(i, i + batchSize));
  }

  const translatedMap = new Map<number, string>();
  const concurrency = hasApiKey ? 6 : 8;
  let firstError: Error | undefined;
  let succeededBatches = 0;

  for (let i = 0; i < batches.length; i += concurrency) {
    const slice = batches.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      slice.map((batch) => translateBatch(batch, fromName, toName, options))
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        succeededBatches++;
        for (const [idx, text] of res.value.entries()) {
          translatedMap.set(idx, text);
        }
      } else if (!firstError) {
        firstError = res.reason instanceof Error ? res.reason : new Error(String(res.reason));
      }
    }
    if (succeededBatches === 0 && firstError) {
      throw firstError;
    }
  }

  const expandedMap = new Map<number, string>();
  for (const [repIdx, indices] of cueGroupByRepIndex.entries()) {
    const translatedText = translatedMap.get(repIdx);
    if (translatedText !== undefined) {
      for (const idx of indices) {
        expandedMap.set(idx, translatedText);
      }
    }
  }

  const translatedCues: SrtCue[] = cues.map((cue) => ({
    ...cue,
    text: expandedMap.get(cue.index) || cue.text
  }));

  return serializeSrt(translatedCues);
}

async function annotateBatch(
  batch: SrtCue[],
  fromLangName: string,
  toLangName: string,
  options: TranslateOptions
): Promise<Map<number, string>> {
  const payload: CueBatchItem[] = batch.map((c) => ({ i: c.index, t: c.text }));
  const prompt = [
    `Analyze the following ${fromLangName} subtitle lines for a language learner whose native language is ${toLangName}.`,
    `For lines containing B2/C1 slang, idioms, or non-literal expressions, append a short inline note at the end in brackets: " [term: ${toLangName} meaning]".`,
    'Omit lines that do not contain B2/C1 idioms or slang.',
    'Return ONLY a JSON array of objects for the annotated lines: [{"i": 1, "t": "original text [idiom: meaning]"}]',
    '',
    JSON.stringify(payload)
  ].join('\n');

  const apiKey =
    options.apiKey ||
    (options.aiProvider === 'openai'
      ? process.env.OPENAI_API_KEY
      : process.env.GEMINI_API_KEY);

  if (!apiKey) {
    return new Map();
  }

  const effectiveProvider = resolveEffectiveProvider(
    options.aiProvider,
    apiKey,
    options.baseUrl
  );

  const rawJson =
    effectiveProvider === 'openai'
      ? await callOpenAiJson(
          prompt,
          apiKey,
          options.model && !options.model.startsWith('gemini-') ? options.model : 'gpt-4o-mini',
          options.baseUrl || 'https://api.openai.com/v1'
        )
      : await callGeminiJson(
          prompt,
          apiKey,
          options.model || 'gemini-2.5-flash',
          options.baseUrl
        );

  const items = parseJsonBatchResponse(rawJson);
  const map = new Map<number, string>();
  for (const item of items) {
    if (typeof item.i === 'number' && typeof item.t === 'string') {
      map.set(item.i, item.t);
    }
  }
  return map;
}

export async function annotateSrtIdioms(options: TranslateOptions): Promise<string> {
  const cues = parseSrt(options.srtContent);
  if (cues.length === 0) return options.srtContent;

  const fromName = getLanguageName(options.fromLang);
  const toName = getLanguageName(options.toLang);
  const batchSize = options.batchSize ?? 250;

  const batches: SrtCue[][] = [];
  for (let i = 0; i < cues.length; i += batchSize) {
    batches.push(cues.slice(i, i + batchSize));
  }

  const annotatedMap = new Map<number, string>();
  const concurrency = 8;

  for (let i = 0; i < batches.length; i += concurrency) {
    const slice = batches.slice(i, i + concurrency);
    const results = await Promise.all(
      slice.map((batch) => annotateBatch(batch, fromName, toName, options))
    );
    for (const batchMap of results) {
      for (const [idx, text] of batchMap.entries()) {
        annotatedMap.set(idx, text);
      }
    }
  }

  const annotatedCues: SrtCue[] = cues.map((cue) => ({
    ...cue,
    text: annotatedMap.get(cue.index) || cue.text
  }));

  return serializeSrt(annotatedCues);
}

export async function transcribeMediaToSrt(
  options: MultimodalTranscribeOptions
): Promise<string> {
  const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Missing Gemini API key for multimodal audio/video transcription');
  }

  const targetName = getLanguageName(options.targetLang);
  const model = options.model || 'gemini-2.5-flash';
  const baseUrl = (
    options.baseUrl || 'https://generativelanguage.googleapis.com/v1beta'
  ).replace(/\/+$/, '');

  const cacheKey = `mm:${model}:${options.targetLang}:${options.mediaBase64.slice(0, 64)}:${options.mediaBase64.length}`;
  const cached = subtitleContentCache.get(cacheKey);
  if (cached) return cached;

  const prompt = [
    `Listen to this media clip and generate accurate SubRip (.srt) subtitles in ${targetName}.`,
    'Use standard SRT format with sequential numbering and HH:MM:SS,mmm --> HH:MM:SS,mmm timestamps.',
    'Output ONLY the raw .srt content without markdown code blocks.'
  ].join('\n');

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: options.mimeType,
                data: options.mediaBase64
              }
            },
            { text: prompt }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini multimodal transcription error (${res.status}): ${errText.slice(0, 800)}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };

  const rawText = (data.candidates?.[0]?.content?.parts?.[0]?.text || '')
    .replace(/^```(?:srt)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  const normalized = normalizeToSrt(rawText, 'srt');
  if (normalized.trim()) {
    subtitleContentCache.set(cacheKey, normalized);
  }
  return normalized;
}
