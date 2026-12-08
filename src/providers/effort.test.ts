import { describe, expect, it } from 'vitest';
import { anthropicThinking, clampEffort, geminiThinking, openaiEfforts } from './effort';

describe('thinking level mapping', () => {
  it('OpenAI: GPT-6.2 Astra has no "none", Luna does; max survives on GPT-6', () => {
    expect(clampEffort('off', openaiEfforts('gpt-6.2-astra')!)).toBe('low');
    expect(clampEffort('off', openaiEfforts('gpt-6-luna')!)).toBe('none');
    expect(clampEffort('max', openaiEfforts('gpt-6.2-sol')!)).toBe('max');
    expect(clampEffort('max', openaiEfforts('gpt-5.2')!)).toBe('xhigh');
    expect(clampEffort('off', openaiEfforts('gpt-5')!)).toBe('minimal');
    expect(openaiEfforts('gpt-4.1')).toBeNull();
  });

  it('Anthropic: thinking off only where the model accepts it', () => {
    expect(anthropicThinking('claude-haiku-5-5', 'off', true)).toMatchObject({ thinking: { type: 'disabled' }, effort: 'low' });
    expect(anthropicThinking('claude-sonnet-5-5', 'off', true)).toMatchObject({ thinking: { type: 'between_tools' }, effort: 'low' });
    expect(anthropicThinking('claude-opus-5-5', 'off', true)).toMatchObject({ thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low' });
    expect(anthropicThinking('claude-fable-5-2', 'xhigh', false)).toEqual({ thinking: undefined, effort: 'xhigh', label: 'xhigh' });
    expect(anthropicThinking('claude-opus-4-6', 'xhigh', false).effort).toBe('high');
    expect(anthropicThinking('claude-haiku-4-5-20251001', 'medium', true)).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 8192 } });
    expect(anthropicThinking('claude-haiku-4-5', 'off', true).thinking).toBeUndefined();
  });

  it('Gemini: per-model levels, minimal only on flash models', () => {
    expect(geminiThinking('gemini-4-carbon', 'max', false).config).toEqual({ thinkingLevel: 'high' });
    expect(geminiThinking('gemini-4-neon', 'max', true).config).toEqual({ thinkingLevel: 'xhigh', includeThoughts: true });
    expect(geminiThinking('gemini-4-hydrogen', 'off', false).config).toEqual({ thinkingLevel: 'low' });
    expect(geminiThinking('models/gemini-3.5-flash-lite', 'off', false).config).toEqual({ thinkingLevel: 'minimal' });
    expect(geminiThinking('gemini-2.5-flash', 'off', true).config).toEqual({ thinkingBudget: 0 });
  });
});
