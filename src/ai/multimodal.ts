import { setMaxListeners } from 'events';
import crypto from 'crypto';
import { AIProviderName, SrtCue } from '../types';
import { getLanguageName, toIso639_1 } from '../languages';
import { normalizeToSrt, parseSrt, serializeSrt } from '../subtitleConverter';
import { subtitleContentCache } from '../cache';
import {
  JobOrigin,
  classifyAiErrorReason,
  metrics,
  sanitizeErrorMessageForLog
} from '../metrics';
import { UnsafeUrlError, assertSafeExternalUrl } from '../urlSafety';

const TRUSTED_AI_BASE_URLS = new Set([
  'https://generativelanguage.googleapis.com/v1beta',
  'https://aiplatform.googleapis.com/v1/publishers/google',
  'https://api.openai.com/v1'
]);

export function isTrustedAiBaseUrl(baseUrl?: string): boolean {
  const normalized = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!normalized) return true;
  const envBase = process.env.AI_BASE_URL?.trim().replace(/\/+$/, '');
  return TRUSTED_AI_BASE_URLS.has(normalized) || Boolean(envBase && normalized === envBase);
}

async function assertSafeAiBaseUrl(baseUrl: string): Promise<string> {
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  if (isTrustedAiBaseUrl(normalized)) {
    return normalized;
  }
  await assertSafeExternalUrl(normalized);
  return normalized;
}

const LLM_REQUEST_TIMEOUT_MS = 18_000;
const MULTIMODAL_REQUEST_TIMEOUT_MS = 30_000;
const GOOGLE_FREE_CHUNK_SIZE = 50;
const GOOGLE_FREE_CONCURRENCY = 16;
const MAX_GLOBAL_GOOGLE_FREE_CHUNKS = 32;
const GOOGLE_FREE_TIMEOUT_MS = 6_000;
const GOOGLE_FREE_HEDGE_DELAY_MS = 1_500;
const GOOGLE_FREE_COOLDOWN_MS = 20_000;

export interface TranslateOptions {
  srtContent: string;
  fromLang: string;
  toLang: string;
  aiProvider: AIProviderName;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  batchSize?: number;
  origin?: JobOrigin;
}

interface LlmJsonResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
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
let googleFreeCooldownUntil = 0;
let activeGoogleFreeChunks = 0;
const googleFreeWaitQueue: Array<() => void> = [];

async function withGoogleFreeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeGoogleFreeChunks >= MAX_GLOBAL_GOOGLE_FREE_CHUNKS) {
    await new Promise<void>((resolve) => googleFreeWaitQueue.push(resolve));
  }
  activeGoogleFreeChunks++;
  try {
    return await fn();
  } finally {
    activeGoogleFreeChunks = Math.max(0, activeGoogleFreeChunks - 1);
    const next = googleFreeWaitQueue.shift();
    if (next) next();
  }
}

function isGoogleFreeOnCooldown(): boolean {
  if (!googleFreeCooldownUntil) return false;
  if (Date.now() >= googleFreeCooldownUntil) {
    googleFreeCooldownUntil = 0;
    return false;
  }
  return true;
}

function setGoogleFreeCooldown(durationMs = GOOGLE_FREE_COOLDOWN_MS): void {
  googleFreeCooldownUntil = Date.now() + durationMs;
}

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
  googleFreeCooldownUntil = 0;
}

async function callGeminiEndpoint(
  prompt: string,
  apiKey: string,
  model: string,
  baseUrl: string
): Promise<Response> {
  const safeBaseUrl = await assertSafeAiBaseUrl(baseUrl);
  const cleanModel = normalizeGeminiModelName(model);
  const url = `${safeBaseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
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
      redirect: 'error',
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
): Promise<LlmJsonResult> {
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
        if (netErr instanceof UnsafeUrlError) {
          throw netErr;
        }
        lastStatus = 503;
        lastErrText = sanitizeErrorMessageForLog(
          netErr instanceof Error ? netErr.message : String(netErr)
        );
        setModelCooldown(apiKey, candidateModel, 30_000);
        continue;
      }

      if (res.ok) {
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };
        return {
          text: data.candidates?.[0]?.content?.parts?.[0]?.text || '[]',
          inputTokens: data.usageMetadata?.promptTokenCount || 0,
          outputTokens: data.usageMetadata?.candidatesTokenCount || 0
        };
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

  throw new Error(
    `Gemini API error (${lastStatus}): ${sanitizeErrorMessageForLog(lastErrText).slice(0, 800)}`
  );
}

async function callOpenAiJson(
  prompt: string,
  apiKey: string,
  model = 'gpt-4o-mini',
  baseUrl = 'https://api.openai.com/v1'
): Promise<LlmJsonResult> {
  const safeBaseUrl = await assertSafeAiBaseUrl(baseUrl);
  const url = `${safeBaseUrl}/chat/completions`;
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
      redirect: 'error',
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
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  return {
    text: data.choices?.[0]?.message?.content || '[]',
    inputTokens: data.usage?.prompt_tokens || 0,
    outputTokens: data.usage?.completion_tokens || 0
  };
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

function mapGoogleFreeItems(chunk: SrtCue[], data: unknown[]): Map<number, string> {
  const map = new Map<number, string>();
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
  if (map.size === 0 && chunk.length > 0) {
    throw new Error('Fallback translation returned empty output');
  }
  return map;
}

function getHttpStatus(err: unknown): number | undefined {
  return (err as { status?: number } | null | undefined)?.status;
}

async function fetchGoogleFreeChunkOnce(
  bodyStr: string,
  sl: string,
  tl: string,
  parentSignal?: AbortSignal
): Promise<unknown[]> {
  const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GOOGLE_FREE_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      },
      body: bodyStr,
      signal: controller.signal
    });
    if (!res.ok) {
      const err = new Error(`Fallback translation HTTP ${res.status}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('Invalid fallback translation payload');
    }
    return data;
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

async function translateChunkViaGoogleFree(
  chunk: SrtCue[],
  sl: string,
  tl: string,
  groupSignal: AbortSignal,
  onRateLimit: () => void
): Promise<Map<number, string>> {
  const body = new URLSearchParams();
  for (const cue of chunk) {
    body.append('q', cue.text);
  }
  const bodyStr = body.toString();

  const c1 = new AbortController();
  const onGroupAbort1 = () => c1.abort();
  if (groupSignal.aborted) {
    c1.abort();
  } else {
    groupSignal.addEventListener('abort', onGroupAbort1, { once: true });
  }

  let p1Settled = false;
  const p1 = fetchGoogleFreeChunkOnce(bodyStr, sl, tl, c1.signal).finally(() => {
    p1Settled = true;
  });
  void p1.catch(() => {});

  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  let c2: AbortController | undefined;
  let onGroupAbort2: (() => void) | undefined;

  try {
    const winner = await new Promise<'p1' | 'hedge'>((resolve) => {
      hedgeTimer = setTimeout(() => resolve('hedge'), GOOGLE_FREE_HEDGE_DELAY_MS);
      void p1.then(
        () => resolve('p1'),
        () => resolve('p1')
      );
    });
    if (hedgeTimer) {
      clearTimeout(hedgeTimer);
      hedgeTimer = undefined;
    }

    if (winner === 'p1' || p1Settled) {
      try {
        const data = await p1;
        return mapGoogleFreeItems(chunk, data);
      } catch (err) {
        const status = getHttpStatus(err);
        if (status === 429 || status === 403) {
          setGoogleFreeCooldown();
          onRateLimit();
          throw err;
        }
        if (status !== undefined && status >= 400 && status < 500) {
          throw err;
        }
        if (groupSignal.aborted) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 150));
        if (groupSignal.aborted) {
          throw err;
        }
        try {
          const retryData = await fetchGoogleFreeChunkOnce(bodyStr, sl, tl, groupSignal);
          return mapGoogleFreeItems(chunk, retryData);
        } catch (retryErr) {
          const retryStatus = getHttpStatus(retryErr);
          if (retryStatus === 429 || retryStatus === 403) {
            setGoogleFreeCooldown();
            onRateLimit();
          }
          throw retryErr;
        }
      }
    }

    if (groupSignal.aborted) {
      const data = await p1;
      return mapGoogleFreeItems(chunk, data);
    }

    c2 = new AbortController();
    onGroupAbort2 = () => c2?.abort();
    groupSignal.addEventListener('abort', onGroupAbort2, { once: true });
    const p2 = fetchGoogleFreeChunkOnce(bodyStr, sl, tl, c2.signal);

    try {
      const data = await Promise.any([p1, p2]);
      c1.abort();
      c2.abort();
      return mapGoogleFreeItems(chunk, data);
    } catch (aggErr) {
      c1.abort();
      c2.abort();
      const errors = aggErr instanceof AggregateError ? aggErr.errors : [aggErr];
      const rateLimitErr = errors.find((e) => {
        const s = getHttpStatus(e);
        return s === 429 || s === 403;
      });
      if (rateLimitErr) {
        setGoogleFreeCooldown();
        onRateLimit();
        throw rateLimitErr;
      }
      throw errors[0] ?? aggErr;
    }
  } finally {
    if (hedgeTimer) clearTimeout(hedgeTimer);
    groupSignal.removeEventListener('abort', onGroupAbort1);
    if (onGroupAbort2) {
      groupSignal.removeEventListener('abort', onGroupAbort2);
    }
  }
}

async function translateCuesViaGoogleFree(
  cues: SrtCue[],
  fromLang: string,
  toLang: string,
  chunkSize = GOOGLE_FREE_CHUNK_SIZE
): Promise<{ map: Map<number, string>; firstError?: Error }> {
  const sl = toIso639_1(fromLang);
  const tl = toIso639_1(toLang);
  const effectiveChunkSize = Math.max(1, chunkSize);
  const chunks: SrtCue[][] = [];
  for (let i = 0; i < cues.length; i += effectiveChunkSize) {
    chunks.push(cues.slice(i, i + effectiveChunkSize));
  }

  const map = new Map<number, string>();
  const groupController = new AbortController();
  setMaxListeners(GOOGLE_FREE_CONCURRENCY * 3, groupController.signal);
  const onRateLimit = () => groupController.abort();
  let firstError: Error | undefined;

  for (let i = 0; i < chunks.length; i += GOOGLE_FREE_CONCURRENCY) {
    if (groupController.signal.aborted) break;
    const wave = chunks.slice(i, i + GOOGLE_FREE_CONCURRENCY);
    const settled = await Promise.allSettled(
      wave.map((chunk) =>
        withGoogleFreeSlot(() =>
          translateChunkViaGoogleFree(chunk, sl, tl, groupController.signal, onRateLimit)
        )
      )
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        for (const [idx, text] of res.value.entries()) {
          map.set(idx, text);
        }
      } else if (!firstError) {
        firstError = res.reason instanceof Error ? res.reason : new Error(String(res.reason));
      }
    }
  }

  return { map, firstError };
}

async function translateBatchViaLlm(
  batch: SrtCue[],
  fromLangName: string,
  toLangName: string,
  apiKey: string,
  options: TranslateOptions
): Promise<{ map: Map<number, string>; inputTokens: number; outputTokens: number }> {
  const payload: CueBatchItem[] = batch.map((c) => ({ i: c.index, t: c.text }));
  const prompt = [
    `Translate the following subtitle dialogue lines from ${fromLangName} to ${toLangName}.`,
    'Preserve line breaks (\\n), speaker tags, italics tags (<i>...</i>), and natural conversational tone.',
    'Return ONLY a JSON array of objects with the exact same "i" (index) and translated "t" (text):',
    '[{"i": 1, "t": "..."}]',
    '',
    JSON.stringify(payload)
  ].join('\n');

  const effectiveProvider = resolveEffectiveProvider(
    options.aiProvider,
    apiKey,
    options.baseUrl
  );

  const llmRes =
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

  const items = parseJsonBatchResponse(llmRes.text);
  const map = new Map<number, string>();
  for (const item of items) {
    if (typeof item.i === 'number' && typeof item.t === 'string') {
      map.set(item.i, item.t);
    }
  }
  if (map.size === 0) {
    throw new Error('AI translation returned empty JSON batch');
  }
  return { map, inputTokens: llmRes.inputTokens, outputTokens: llmRes.outputTokens };
}

async function translateCuesViaLlm(
  cues: SrtCue[],
  fromLangName: string,
  toLangName: string,
  apiKey: string,
  options: TranslateOptions
): Promise<{ map: Map<number, string>; inputTokens: number; outputTokens: number }> {
  const batchSize = options.batchSize ?? 120;
  const batches: SrtCue[][] = [];
  for (let i = 0; i < cues.length; i += batchSize) {
    batches.push(cues.slice(i, i + batchSize));
  }

  const translatedMap = new Map<number, string>();
  let inputTokens = 0;
  let outputTokens = 0;
  const concurrency = 6;
  let firstError: Error | undefined;
  let succeededBatches = 0;

  for (let i = 0; i < batches.length; i += concurrency) {
    const slice = batches.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      slice.map((batch) => translateBatchViaLlm(batch, fromLangName, toLangName, apiKey, options))
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        succeededBatches++;
        inputTokens += res.value.inputTokens;
        outputTokens += res.value.outputTokens;
        for (const [idx, text] of res.value.map.entries()) {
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

  return { map: translatedMap, inputTokens, outputTokens };
}

function finalizeTranslatedSrt(
  cues: SrtCue[],
  cueGroupByRepIndex: Map<number, number[]>,
  translatedMap: Map<number, string>
): string {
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

export async function translateSrtContent(options: TranslateOptions): Promise<string> {
  if (options.baseUrl) {
    await assertSafeAiBaseUrl(options.baseUrl);
  }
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

  if (!options.apiKey && options.baseUrl && !isTrustedAiBaseUrl(options.baseUrl)) {
    throw new UnsafeUrlError('Custom aiBaseUrl requires caller-supplied apiKey');
  }

  const fromName = getLanguageName(options.fromLang);
  const toName = getLanguageName(options.toLang);
  const apiKey = (
    options.apiKey ||
    (options.aiProvider === 'openai'
      ? process.env.OPENAI_API_KEY
      : process.env.GEMINI_API_KEY) ||
    ''
  ).trim();

  const translatedMap = new Map<number, string>();
  const gtxChunkSize = options.batchSize ?? GOOGLE_FREE_CHUNK_SIZE;
  const skippedGoogleForCooldown = Boolean(apiKey && isGoogleFreeOnCooldown());
  let gtxError: Error | undefined;

  if (!skippedGoogleForCooldown) {
    const gtxT0 = Date.now();
    const gtxResult = await translateCuesViaGoogleFree(
      uniqueCues,
      options.fromLang,
      options.toLang,
      gtxChunkSize
    );
    gtxError = gtxResult.firstError;
    for (const [idx, text] of gtxResult.map.entries()) {
      translatedMap.set(idx, text);
    }

    const allTranslated = translatedMap.size === uniqueCues.length;
    if (allTranslated || (!apiKey && translatedMap.size > 0)) {
      metrics.recordTranslation('freeBuiltIn', Date.now() - gtxT0, false, options.origin);
      return finalizeTranslatedSrt(cues, cueGroupByRepIndex, translatedMap);
    }
    if (!apiKey) {
      metrics.recordTranslation('freeBuiltIn', Date.now() - gtxT0, true, options.origin);
      throw gtxError || new Error('Fallback translation returned empty output');
    }
  }

  const missingCues = uniqueCues.filter((c) => !translatedMap.has(c.index));
  const effectiveProvider = resolveEffectiveProvider(
    options.aiProvider,
    apiKey,
    options.baseUrl
  );
  const byokEngine = effectiveProvider === 'openai' ? 'openaiByok' : 'geminiByok';
  const llmT0 = Date.now();

  try {
    const llmRes = await translateCuesViaLlm(missingCues, fromName, toName, apiKey, options);
    for (const [idx, text] of llmRes.map.entries()) {
      translatedMap.set(idx, text);
    }
    const elapsedMs = Date.now() - llmT0;
    metrics.recordTranslation(byokEngine, elapsedMs, false, options.origin);
    metrics.recordAiUsage({
      task: 'translate',
      durationMs: elapsedMs,
      inputTokens: llmRes.inputTokens,
      outputTokens: llmRes.outputTokens,
      isError: false,
      origin: options.origin
    });
    return finalizeTranslatedSrt(cues, cueGroupByRepIndex, translatedMap);
  } catch (llmErr) {
    if (llmErr instanceof UnsafeUrlError) {
      throw llmErr;
    }
    if (skippedGoogleForCooldown) {
      const fbT0 = Date.now();
      const recovery = await translateCuesViaGoogleFree(
        missingCues,
        options.fromLang,
        options.toLang,
        gtxChunkSize
      );
      if (recovery.map.size > 0) {
        for (const [idx, text] of recovery.map.entries()) {
          translatedMap.set(idx, text);
        }
        metrics.recordTranslation('quotaFallback', Date.now() - fbT0, false, options.origin);
        return finalizeTranslatedSrt(cues, cueGroupByRepIndex, translatedMap);
      }
    }

    if (translatedMap.size > 0) {
      return finalizeTranslatedSrt(cues, cueGroupByRepIndex, translatedMap);
    }

    const elapsedMs = Date.now() - llmT0;
    metrics.recordTranslation(byokEngine, elapsedMs, true, options.origin);
    metrics.recordAiUsage({
      task: 'translate',
      durationMs: elapsedMs,
      isError: true,
      errorReason: classifyAiErrorReason(llmErr),
      origin: options.origin
    });
    throw llmErr;
  }
}

async function annotateBatch(
  batch: SrtCue[],
  fromLangName: string,
  toLangName: string,
  options: TranslateOptions
): Promise<{ map: Map<number, string>; inputTokens: number; outputTokens: number; called: boolean }> {
  const payload: CueBatchItem[] = batch.map((c) => ({ i: c.index, t: c.text }));
  const prompt = [
    `Analyze the following ${fromLangName} subtitle lines for a language learner whose native language is ${toLangName}.`,
    `For lines containing B2/C1 slang, idioms, or non-literal expressions, append a short inline note at the end in brackets: " [term: ${toLangName} meaning]".`,
    'Omit lines that do not contain B2/C1 idioms or slang.',
    'Return ONLY a JSON array of objects for the annotated lines: [{"i": 1, "t": "original text [idiom: meaning]"}]',
    '',
    JSON.stringify(payload)
  ].join('\n');

  if (!options.apiKey && options.baseUrl && !isTrustedAiBaseUrl(options.baseUrl)) {
    throw new UnsafeUrlError('Custom aiBaseUrl requires caller-supplied apiKey');
  }

  const apiKey =
    options.apiKey ||
    (options.aiProvider === 'openai'
      ? process.env.OPENAI_API_KEY
      : process.env.GEMINI_API_KEY);

  if (!apiKey) {
    return { map: new Map(), inputTokens: 0, outputTokens: 0, called: false };
  }

  const effectiveProvider = resolveEffectiveProvider(
    options.aiProvider,
    apiKey,
    options.baseUrl
  );

  const llmRes =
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

  const items = parseJsonBatchResponse(llmRes.text);
  const map = new Map<number, string>();
  for (const item of items) {
    if (typeof item.i === 'number' && typeof item.t === 'string') {
      map.set(item.i, item.t);
    }
  }
  return {
    map,
    inputTokens: llmRes.inputTokens,
    outputTokens: llmRes.outputTokens,
    called: true
  };
}

export async function annotateSrtIdioms(options: TranslateOptions): Promise<string> {
  const cues = parseSrt(options.srtContent);
  if (cues.length === 0) return options.srtContent;

  if (!options.apiKey && options.baseUrl && !isTrustedAiBaseUrl(options.baseUrl)) {
    throw new UnsafeUrlError('Custom aiBaseUrl requires caller-supplied apiKey');
  }

  const eligibleCues = cues.filter((c) => /\p{L}/u.test(c.text.replace(/<[^>]+>/g, '')));
  if (eligibleCues.length === 0) return serializeSrt(cues);

  const fromName = getLanguageName(options.fromLang);
  const toName = getLanguageName(options.toLang);
  const batchSize = options.batchSize ?? 250;

  const batches: SrtCue[][] = [];
  for (let i = 0; i < eligibleCues.length; i += batchSize) {
    batches.push(eligibleCues.slice(i, i + batchSize));
  }

  const annotatedMap = new Map<number, string>();
  const concurrency = 3;
  const t0 = Date.now();
  let calledAny = false;
  let succeededBatches = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let firstError: unknown;

  for (let i = 0; i < batches.length; i += concurrency) {
    const slice = batches.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      slice.map((batch) => annotateBatch(batch, fromName, toName, options))
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        const batchRes = res.value;
        if (batchRes.called) calledAny = true;
        succeededBatches++;
        inputTokens += batchRes.inputTokens;
        outputTokens += batchRes.outputTokens;
        for (const [idx, text] of batchRes.map.entries()) {
          annotatedMap.set(idx, text);
        }
      } else if (firstError === undefined) {
        firstError = res.reason;
      }
    }
    if (succeededBatches === 0 && firstError !== undefined) {
      metrics.recordAiUsage({
        task: 'annotate',
        durationMs: Date.now() - t0,
        inputTokens,
        outputTokens,
        isError: true,
        errorReason: classifyAiErrorReason(firstError),
        origin: options.origin
      });
      throw firstError;
    }
  }

  if (calledAny) {
    metrics.recordAiUsage({
      task: 'annotate',
      durationMs: Date.now() - t0,
      inputTokens,
      outputTokens,
      isError: false,
      origin: options.origin
    });
  } else if (firstError !== undefined) {
    metrics.recordAiUsage({
      task: 'annotate',
      durationMs: Date.now() - t0,
      inputTokens,
      outputTokens,
      isError: true,
      errorReason: classifyAiErrorReason(firstError),
      origin: options.origin
    });
    throw firstError;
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
  if (!options.apiKey && options.baseUrl && !isTrustedAiBaseUrl(options.baseUrl)) {
    throw new UnsafeUrlError('Custom aiBaseUrl requires caller-supplied apiKey');
  }

  const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Missing Gemini API key for multimodal audio/video transcription');
  }

  const targetName = getLanguageName(options.targetLang);
  const model = options.model || 'gemini-2.5-flash';
  const baseUrl = await assertSafeAiBaseUrl(
    options.baseUrl || 'https://generativelanguage.googleapis.com/v1beta'
  );

  const mediaDigest = crypto.createHash('sha256').update(options.mediaBase64).digest('hex');
  const cacheKey = `mm:${model}:${baseUrl}:${options.mimeType}:${options.targetLang}:${mediaDigest}`;
  const cached = subtitleContentCache.get(cacheKey);
  if (cached) return cached;

  const prompt = [
    `Listen to this media clip and generate accurate SubRip (.srt) subtitles in ${targetName}.`,
    'Use standard SRT format with sequential numbering and HH:MM:SS,mmm --> HH:MM:SS,mmm timestamps.',
    'Output ONLY the raw .srt content without markdown code blocks.'
  ].join('\n');

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const t0 = Date.now();
  let res: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MULTIMODAL_REQUEST_TIMEOUT_MS);
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: controller.signal,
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
  } catch (netErr) {
    clearTimeout(timer);
    metrics.recordAiUsage({
      task: 'transcribe',
      durationMs: Date.now() - t0,
      isError: true,
      errorReason: classifyAiErrorReason(netErr),
      origin: 'user'
    });
    const rawMsg = netErr instanceof Error ? netErr.message : String(netErr);
    throw new Error(`Gemini multimodal transcription error: ${sanitizeErrorMessageForLog(rawMsg)}`);
  }

  try {
    if (!res.ok) {
      metrics.recordAiUsage({
        task: 'transcribe',
        durationMs: Date.now() - t0,
        isError: true,
        errorReason: classifyAiErrorReason(res.status),
        origin: 'user'
      });
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Gemini multimodal transcription error (${res.status}): ${sanitizeErrorMessageForLog(errText).slice(0, 800)}`
      );
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };

    const rawText = (data.candidates?.[0]?.content?.parts?.[0]?.text || '')
      .replace(/^```(?:srt)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();

    const normalized = normalizeToSrt(rawText, 'srt');
    if (normalized.trim()) {
      subtitleContentCache.set(cacheKey, normalized);
    }
    metrics.recordAiUsage({
      task: 'transcribe',
      durationMs: Date.now() - t0,
      inputTokens: data.usageMetadata?.promptTokenCount || 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount || 0,
      isError: false,
      origin: 'user'
    });
    return normalized;
  } finally {
    clearTimeout(timer);
  }
}
