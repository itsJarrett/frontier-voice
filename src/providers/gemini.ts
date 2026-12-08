import { pcm16ToWav } from '../audio/wav';
import { base64ToBytes, bytesToBase64 } from '../util';
import { geminiThinking } from './effort';
import { request } from './http';
import { parseData, readSSE } from './sse';
import { ProviderError, toSource, type ChatHandlers, type ChatRequest, type ChatResult, type Usage } from './types';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Per-request output cap on Gemini 4. */
const MAX_OUTPUT = 65536;

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType?: string; data?: string };
  audioTranscription?: { text?: string };
}

/** A generateContent response (or stream chunk), reduced to the fields this app reads. */
interface GeminiResponse {
  error?: { message?: string; code?: number };
  promptFeedback?: { blockReason?: string };
  candidates?: {
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
    groundingMetadata?: {
      webSearchQueries?: string[];
      groundingChunks?: { web?: { uri?: string; title?: string } }[];
      searchEntryPoint?: { renderedContent?: string };
    };
  }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

function headers(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' };
}

function modelUrl(model: string, method: string): string {
  return `${BASE}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:${method}`;
}

export async function streamGemini(req: ChatRequest, h: ChatHandlers): Promise<ChatResult> {
  const thinking = geminiThinking(req.model, req.thinking, req.showThinking);
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: req.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { maxOutputTokens: Math.min(req.maxTokens, MAX_OUTPUT), thinkingConfig: thinking.config },
  };
  if (req.webSearch) body.tools = [{ google_search: {} }];
  const res = await request(
    modelUrl(req.model, 'streamGenerateContent?alt=sse'),
    { method: 'POST', headers: headers(req.apiKey), body: JSON.stringify(body), signal: req.signal },
    'gemini',
  );

  let text = '';
  let finish = '';
  let usage: Usage | undefined;
  const queries = new Set<string>();
  const sources = new Set<string>();
  let widgetShown = false;
  for await (const ev of readSSE(res)) {
    const d = parseData<GeminiResponse>(ev);
    if (!d) break;
    if (d.error) throw new ProviderError(`Gemini: ${d.error.message ?? 'stream error'}`, Number(d.error.code) || 0);
    if (d.promptFeedback?.blockReason) throw new ProviderError(`Gemini blocked the request (${d.promptFeedback.blockReason}).`);
    const c = d.candidates?.[0];
    for (const p of c?.content?.parts ?? []) {
      if (typeof p.text !== 'string' || !p.text) continue;
      if (p.thought) {
        h.onThinking?.(p.text);
      } else {
        text += p.text;
        h.onText(p.text);
      }
    }
    const g = c?.groundingMetadata;
    for (const q of g?.webSearchQueries ?? []) {
      if (queries.has(q)) continue;
      queries.add(q);
      h.onStatus?.(`Searched: ${q}`);
    }
    for (const chunk of g?.groundingChunks ?? []) {
      const src = toSource({ url: chunk.web?.uri, title: chunk.web?.title });
      if (!src || sources.has(src.url)) continue;
      sources.add(src.url);
      h.onSource?.(src);
    }
    const widget = g?.searchEntryPoint?.renderedContent;
    if (widget && !widgetShown) {
      widgetShown = true;
      h.onSearchWidget?.(widget);
    }
    if (c?.finishReason) finish = c.finishReason;
    const u = d.usageMetadata;
    if (u) usage = { input: u.promptTokenCount, output: u.candidatesTokenCount, reasoning: u.thoughtsTokenCount };
  }
  if (!text && finish === 'MAX_TOKENS')
    throw new ProviderError('Gemini used the whole output budget thinking. Raise "Max output tokens" or lower the thinking level.');
  if (!text && finish && finish !== 'STOP') throw new ProviderError(`Gemini stopped without an answer (${finish}).`);
  return { text, usage, stopReason: finish };
}

const NON_CHAT = /embedding|tts|image|transcribe|live|robotics|veo|imagen|lyria|aqa|banana|omni|decision|antigravity|research/;

export async function listGeminiModels(apiKey: string): Promise<string[]> {
  const res = await request(`${BASE}/models?pageSize=1000`, { headers: headers(apiKey) }, 'gemini');
  const j: { models?: { name: string; supportedGenerationMethods?: string[] }[] } = await res.json();
  return (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((id) => id.startsWith('gemini') && !NON_CHAT.test(id));
}

async function generate(apiKey: string, model: string, body: unknown, signal: AbortSignal): Promise<GeminiResponse> {
  const res = await request(
    modelUrl(model, 'generateContent'),
    { method: 'POST', headers: headers(apiKey), body: JSON.stringify(body), signal },
    'gemini',
  );
  return res.json();
}

export async function transcribeGemini(
  apiKey: string,
  audio: Blob,
  opts: { model: string; language: string; vocabulary: string },
  signal: AbortSignal,
): Promise<string> {
  const data = bytesToBase64(new Uint8Array(await audio.arrayBuffer()));
  const vocabulary = opts.vocabulary
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  let body: Record<string, unknown>;
  if (opts.model.includes('transcribe')) {
    const config: Record<string, unknown> = {};
    if (opts.language) config.languageCodes = [opts.language];
    if (vocabulary.length) config.customVocabulary = vocabulary;
    body = { contents: [{ parts: [{ inlineData: { mimeType: 'audio/wav', data } }] }] };
    if (Object.keys(config).length) body.generationConfig = { audioTranscriptionConfig: config };
  } else {
    const hint = vocabulary.length ? ` Expect terms like: ${vocabulary.join(', ')}.` : '';
    body = {
      contents: [
        {
          parts: [
            { text: `Transcribe this speech verbatim. Output only the transcript.${hint}` },
            { inlineData: { mimeType: 'audio/wav', data } },
          ],
        },
      ],
    };
  }
  const j = await generate(apiKey, opts.model, body, signal);
  return (j.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.audioTranscription?.text ?? (p.thought ? '' : (p.text ?? '')))
    .join('')
    .trim();
}

export async function synthGemini(
  apiKey: string,
  text: string,
  opts: { model: string; voice: string; style: string },
  signal: AbortSignal,
): Promise<Blob> {
  const part: Record<string, unknown> = { text };
  if (opts.style.trim()) part.speech_metadata = { style: opts.style.trim() };
  const j = await generate(
    apiKey,
    opts.model,
    {
      contents: [{ role: 'user', parts: [part] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice: opts.voice } } },
    },
    signal,
  );
  const inline = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
  if (!inline?.data) throw new ProviderError('Gemini TTS returned no audio.');
  const bytes = base64ToBytes(inline.data);
  const mime = (inline.mimeType ?? '').toLowerCase();
  // Unary 3.8 TTS returns a complete WAV; raw L16 (24 kHz mono little-endian) gets a header.
  const riff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
  if (mime.includes('wav') || riff) return new Blob([bytes], { type: 'audio/wav' });
  return pcm16ToWav(bytes, Number(/rate=(\d+)/.exec(mime)?.[1] ?? 24000));
}
