import type { ModelSlot, ProviderId } from '../settings';
import { streamAnthropic, listAnthropicModels } from './anthropic';
import { anthropicThinking, clampEffort, geminiThinking, openaiEfforts } from './effort';
import { listGeminiModels, streamGemini } from './gemini';
import { listOpenAIModels, streamOpenAI } from './openai';
import type { ChatHandlers, ChatRequest, ChatResult } from './types';

export function streamChat(req: ChatRequest, h: ChatHandlers): Promise<ChatResult> {
  switch (req.provider) {
    case 'openai':
      return streamOpenAI(req, h);
    case 'anthropic':
      return streamAnthropic(req, h);
    case 'gemini':
      return streamGemini(req, h);
  }
}

export function listModels(provider: ProviderId, apiKey: string): Promise<string[]> {
  switch (provider) {
    case 'openai':
      return listOpenAIModels(apiKey);
    case 'anthropic':
      return listAnthropicModels(apiKey);
    case 'gemini':
      return listGeminiModels(apiKey);
  }
}

/** The native thinking setting a slot actually sends, e.g. "xhigh", "off", "budget 8192". */
export function effectiveThinking(slot: ModelSlot): string {
  switch (slot.provider) {
    case 'openai': {
      const allowed = openaiEfforts(slot.model);
      return allowed ? clampEffort(slot.thinking, allowed) : 'n/a';
    }
    case 'anthropic':
      return anthropicThinking(slot.model, slot.thinking, false).label;
    case 'gemini':
      return geminiThinking(slot.model, slot.thinking, false).label;
  }
}
