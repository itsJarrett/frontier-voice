import { DEEP_PROMPT, VOICE_PROMPT } from './prompts';

export type ProviderId = 'openai' | 'anthropic' | 'gemini';
export const PROVIDERS: readonly ProviderId[] = ['anthropic', 'openai', 'gemini'];
export const PROVIDER_LABEL: Record<ProviderId, string> = {
  openai: 'OpenAI (ChatGPT)',
  anthropic: 'Anthropic (Claude)',
  gemini: 'Google (Gemini)',
};

/** Provider-neutral thinking scale; each provider maps it onto what the model accepts. */
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
export const THINKING_LABEL: Record<ThinkingLevel, string> = {
  off: 'Off',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

export type Route = 'auto' | 'deep' | 'voice';
export type EngineChoice = 'auto' | 'browser' | 'openai' | 'gemini';
export type ThinkingAudioMode = 'silent' | 'tone' | 'applemusic' | 'stream' | 'release';
export type Delivery = 'full' | 'digest';

export interface ModelSlot {
  provider: ProviderId;
  model: string;
  thinking: ThinkingLevel;
  webSearch: boolean;
}

export interface Settings {
  keys: Record<ProviderId, string>;
  rememberKeys: boolean;
  /** Frontier model: deep, slow, thorough. */
  deep: ModelSlot;
  /** Voice model: fast conversational front end that can hand off to `deep`. */
  voice: ModelSlot;
  maxOutputTokens: number;
  routing: Route;
  delivery: Delivery;
  announceDeep: boolean;
  showThinking: boolean;
  historyTurns: number;
  stt: { engine: EngineChoice; openaiModel: string; geminiModel: string; language: string; vocabulary: string };
  tts: {
    engine: EngineChoice;
    openaiModel: string;
    openaiVoice: string;
    geminiModel: string;
    geminiVoice: string;
    browserVoice: string;
    rate: number;
    style: string;
  };
  handsFree: {
    enabled: boolean;
    silenceMs: number;
    sensitivity: number;
    bargeIn: boolean;
    wakePhrase: string;
    followUpSec: number;
    keepAwake: boolean;
  };
  thinkingAudio: { mode: ThinkingAudioMode; streamUrl: string; musicToken: string; playlistId: string; playlistName: string };
  prompts: { deep: string; voice: string };
}

export const MODEL_DEFAULTS: Record<ProviderId, { deep: string; voice: string }> = {
  openai: { deep: 'gpt-6.2-astra', voice: 'gpt-6-luna' },
  anthropic: { deep: 'claude-opus-5-5', voice: 'claude-haiku-5-5' },
  gemini: { deep: 'gemini-4-carbon', voice: 'gemini-3.5-flash-lite' },
};

export const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];
export const GEMINI_VOICES = [
  'Kore', 'Puck', 'Charon', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Zephyr', 'Callirrhoe', 'Autonoe', 'Enceladus',
  'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia',
  'Sadaltager', 'Sulafat',
];

export function defaultSettings(): Settings {
  return {
    keys: { openai: '', anthropic: '', gemini: '' },
    rememberKeys: true,
    deep: { provider: 'anthropic', model: MODEL_DEFAULTS.anthropic.deep, thinking: 'high', webSearch: false },
    voice: { provider: 'anthropic', model: MODEL_DEFAULTS.anthropic.voice, thinking: 'off', webSearch: false },
    maxOutputTokens: 64000,
    routing: 'auto',
    delivery: 'full',
    announceDeep: true,
    showThinking: true,
    historyTurns: 30,
    stt: { engine: 'auto', openaiModel: 'gpt-transcribe', geminiModel: 'gemini-3.5-transcribe', language: 'en-US', vocabulary: '' },
    tts: {
      engine: 'auto',
      openaiModel: 'gpt-realtime-2.1-mini',
      openaiVoice: 'marin',
      geminiModel: 'gemini-3.8-flash-tts',
      geminiVoice: 'Kore',
      browserVoice: '',
      rate: 1.05,
      style: 'Clear, confident and brisk, like a senior engineer explaining something to a colleague.',
    },
    handsFree: {
      enabled: false,
      silenceMs: 1400,
      sensitivity: 0.5,
      bargeIn: true,
      wakePhrase: '',
      followUpSec: 25,
      keepAwake: true,
    },
    thinkingAudio: { mode: 'tone', streamUrl: '', musicToken: '', playlistId: '', playlistName: '' },
    prompts: { deep: DEEP_PROMPT, voice: VOICE_PROMPT },
  };
}

const SETTINGS_KEY = 'fv.settings.v1';
const KEYS_KEY = 'fv.keys.v1';

/** Overlay `stored` onto `base`, keeping only keys/types that exist in the defaults. */
function merge<T>(base: T, stored: unknown): T {
  if (stored == null || typeof stored !== 'object' || Array.isArray(stored)) return base;
  const out = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(base as Record<string, unknown>)) {
    const s = (stored as Record<string, unknown>)[k];
    if (s === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = merge(v, s);
    else if (typeof s === typeof v) out[k] = s;
  }
  return out as T;
}

function readJson(storage: Storage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function loadSettings(): Settings {
  const s = merge(defaultSettings(), readJson(localStorage, SETTINGS_KEY));
  s.keys = merge(s.keys, readJson(localStorage, KEYS_KEY) ?? readJson(sessionStorage, KEYS_KEY));
  return s;
}

export function saveSettings(s: Settings): void {
  const { keys, ...rest } = s;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(rest));
  const keep = s.rememberKeys ? localStorage : sessionStorage;
  const drop = s.rememberKeys ? sessionStorage : localStorage;
  keep.setItem(KEYS_KEY, JSON.stringify(keys));
  drop.removeItem(KEYS_KEY);
}

/** When a slot points at a provider without a key, move it to one that has a key. */
export function adoptAvailableProviders(s: Settings): void {
  const withKey = PROVIDERS.filter((p) => s.keys[p].trim());
  if (!withKey.length) return;
  for (const slot of ['deep', 'voice'] as const) {
    if (s.keys[s[slot].provider].trim()) continue;
    const p = withKey[0];
    s[slot].provider = p;
    s[slot].model = MODEL_DEFAULTS[p][slot];
  }
}

export type SpeechKind = 'browser' | 'openai' | 'gemini';

export function browserSttSupported(): boolean {
  return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

/** Speech-to-text engine actually used; `null` when nothing is available. */
export function resolveStt(s: Settings): SpeechKind | null {
  const e = s.stt.engine;
  if (e === 'openai' || e === 'gemini') return s.keys[e] ? e : browserSttSupported() ? 'browser' : null;
  if (e === 'browser') return browserSttSupported() ? 'browser' : null;
  if (s.keys.openai) return 'openai';
  if (s.keys.gemini) return 'gemini';
  return browserSttSupported() ? 'browser' : null;
}

/** Text-to-speech engine actually used. Gemini is preferred for `auto`: it is a dedicated TTS model. */
export function resolveTts(s: Settings): SpeechKind {
  const e = s.tts.engine;
  if (e === 'openai' || e === 'gemini') return s.keys[e] ? e : 'browser';
  if (e === 'browser') return 'browser';
  if (s.keys.gemini) return 'gemini';
  if (s.keys.openai) return 'openai';
  return 'browser';
}
