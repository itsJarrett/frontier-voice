import type { ThinkingLevel } from '../settings';

/** Every native effort value used by the three providers, in increasing order of thinking. */
const SCALE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type NativeEffort = (typeof SCALE)[number];

const FROM_LEVEL: Record<ThinkingLevel, NativeEffort> = {
  off: 'none',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

/** Map a unified level onto the closest value a model accepts. */
export function clampEffort(level: ThinkingLevel, allowed: readonly NativeEffort[]): NativeEffort {
  const target = SCALE.indexOf(FROM_LEVEL[level]);
  let best = allowed[0];
  let bestDistance = Infinity;
  for (const a of allowed) {
    const d = Math.abs(SCALE.indexOf(a) - target);
    if (d < bestDistance) {
      best = a;
      bestDistance = d;
    }
  }
  return best;
}

/** `reasoning.effort` values per OpenAI model family; null = not a reasoning model. */
export function openaiEfforts(model: string): readonly NativeEffort[] | null {
  const m = model.toLowerCase();
  if (/^gpt-6\.2-(astra|sol)/.test(m)) return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (/^gpt-6/.test(m)) return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const v = /^gpt-5(?:\.(\d+))?/.exec(m);
  if (v) {
    const minor = Number(v[1] ?? 0);
    if (minor === 0) return ['minimal', 'low', 'medium', 'high'];
    if (minor === 1) return ['none', 'low', 'medium', 'high'];
    return ['none', 'low', 'medium', 'high', 'xhigh'];
  }
  if (/^o\d/.test(m)) return ['low', 'medium', 'high'];
  if (/^(gpt-4|gpt-3|chatgpt)/.test(m)) return null;
  return ['low', 'medium', 'high', 'xhigh', 'max'];
}

export interface AnthropicThinking {
  thinking?: Record<string, unknown>;
  effort?: NativeEffort;
  /** Legacy (pre-4.6) extended thinking budget. */
  budget?: number;
  label: string;
}

/**
 * Claude 4.6+ uses adaptive thinking steered by `output_config.effort`; older models use
 * `thinking.budget_tokens`. Opus/Fable cannot turn thinking off, so "off" means lowest effort there.
 */
export function anthropicThinking(model: string, level: ThinkingLevel, showThinking: boolean): AnthropicThinking {
  const v = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model.toLowerCase());
  const line = v?.[1] ?? '';
  const major = Number(v?.[2] ?? 99);
  const minor = Number(v?.[3] ?? 0);
  if (major < 4 || (major === 4 && minor < 6)) {
    if (level === 'off') return { label: 'off' };
    const budget = { low: 2048, medium: 8192, high: 16000, xhigh: 24000, max: 32000 }[level];
    return { thinking: { type: 'enabled', budget_tokens: budget }, budget, label: `budget ${budget}` };
  }
  const adaptive = showThinking ? { type: 'adaptive', display: 'summarized' } : undefined;
  if (level === 'off') {
    if (line === 'haiku') return { thinking: { type: 'disabled' }, effort: 'low', label: 'off' };
    if (line === 'sonnet' && major >= 5) return { thinking: { type: 'between_tools' }, effort: 'low', label: 'off' };
    return { thinking: adaptive, effort: 'low', label: 'low (min)' };
  }
  const allowed: NativeEffort[] = major >= 5 ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'max'];
  const effort = clampEffort(level, allowed);
  return { thinking: adaptive, effort, label: effort };
}

export interface GeminiThinking {
  config: Record<string, unknown>;
  label: string;
}

/** Gemini 3+/4 take `thinkingLevel`; the 2.5 series takes `thinkingBudget`. */
export function geminiThinking(model: string, level: ThinkingLevel, showThinking: boolean): GeminiThinking {
  const m = model.toLowerCase().replace(/^models\//, '');
  const include = showThinking ? { includeThoughts: true } : {};
  if (/^gemini-2\.5/.test(m)) {
    const flash = m.includes('flash');
    const budget =
      level === 'off' ? (flash ? 0 : 128) : { low: 1024, medium: 8192, high: 16384, xhigh: 24576, max: flash ? 24576 : 32768 }[level];
    return { config: { thinkingBudget: budget, ...(budget ? include : {}) }, label: `budget ${budget}` };
  }
  let allowed: NativeEffort[];
  if (/^gemini-4-(carbon|argon)/.test(m) || /^gemini-3\.8-flash(?!-lite)/.test(m)) allowed = ['low', 'medium', 'high'];
  else if (/^gemini-4/.test(m)) allowed = ['low', 'medium', 'high', 'xhigh'];
  else if (/^gemini-3(\.\d+)?-flash/.test(m)) allowed = ['minimal', 'low', 'medium', 'high'];
  else if (/^gemini-3/.test(m)) allowed = ['low', 'high'];
  else allowed = ['low', 'medium', 'high'];
  const thinkingLevel = clampEffort(level, allowed);
  return { config: { thinkingLevel, ...include }, label: thinkingLevel };
}
