import type { ProviderId, ThinkingLevel } from '../settings';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  provider: ProviderId;
  apiKey: string;
  model: string;
  system: string;
  messages: ChatMessage[];
  thinking: ThinkingLevel;
  webSearch: boolean;
  /** Request thinking summaries where the provider supports them. */
  showThinking: boolean;
  maxTokens: number;
  signal: AbortSignal;
}

export interface Source {
  url: string;
  title?: string;
}

/** Read `{url, title}` out of an untyped provider payload item. */
export function toSource(v: unknown): Source | null {
  if (!v || typeof v !== 'object') return null;
  const { url, title } = v as { url?: unknown; title?: unknown };
  return typeof url === 'string' ? { url, title: typeof title === 'string' ? title : undefined } : null;
}

export interface ChatHandlers {
  onText(delta: string): void;
  onThinking?(delta: string): void;
  /** Human-readable progress, e.g. "Searching: rust pin projection". */
  onStatus?(status: string): void;
  onSource?(source: Source): void;
  /** Google Search grounding widget HTML that Gemini's terms require showing. */
  onSearchWidget?(html: string): void;
}

export interface Usage {
  input?: number;
  output?: number;
  reasoning?: number;
  searches?: number;
}

export interface ChatResult {
  text: string;
  usage?: Usage;
  stopReason?: string;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
