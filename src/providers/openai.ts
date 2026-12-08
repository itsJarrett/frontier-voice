import { clampEffort, openaiEfforts } from './effort';
import { request } from './http';
import { parseData, readSSE } from './sse';
import { ProviderError, toSource, type ChatHandlers, type ChatRequest, type ChatResult, type Usage } from './types';

const BASE = 'https://api.openai.com/v1';

/** Set once an org is refused reasoning summaries (they can require organization verification). */
let summariesRefused = false;

/** Responses API stream events, reduced to the fields this app reads. */
interface OpenAIEvent {
  type?: string;
  delta?: unknown;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; action?: { query?: string; queries?: string[]; sources?: unknown[] } };
  annotation?: { type?: string; url?: string; title?: string };
  response?: {
    usage?: { input_tokens?: number; output_tokens?: number; output_tokens_details?: { reasoning_tokens?: number } };
    incomplete_details?: { reason?: string };
    error?: { message?: string };
  };
}

export async function streamOpenAI(req: ChatRequest, h: ChatHandlers): Promise<ChatResult> {
  const allowed = openaiEfforts(req.model);
  const effort = allowed ? clampEffort(req.thinking, allowed) : null;
  const post = (withSummary: boolean) => {
    const body: Record<string, unknown> = {
      model: req.model,
      stream: true,
      store: false,
      instructions: req.system,
      input: req.messages.map((m) => ({ role: m.role, content: m.content })),
      max_output_tokens: req.maxTokens,
    };
    if (effort) body.reasoning = withSummary ? { effort, summary: 'auto' } : { effort };
    if (req.webSearch) {
      body.tools = [{ type: 'web_search' }];
      body.include = ['web_search_call.action.sources'];
    }
    return request(
      `${BASE}/responses`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${req.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: req.signal,
      },
      'openai',
    );
  };

  const wantSummary = !!effort && effort !== 'none' && req.showThinking && !summariesRefused;
  let res: Response;
  try {
    res = await post(wantSummary);
  } catch (e) {
    const refused = e instanceof ProviderError && (e.status === 400 || e.status === 403) && /verif|summar/i.test(e.message);
    if (!wantSummary || !refused) throw e;
    summariesRefused = true;
    res = await post(false);
  }

  let text = '';
  let usage: Usage | undefined;
  let stopReason: string | undefined;
  let summaryParts = 0;
  for await (const ev of readSSE(res)) {
    const d = parseData<OpenAIEvent>(ev);
    if (!d) break;
    switch (d.type) {
      case 'response.output_text.delta':
        if (typeof d.delta === 'string') {
          text += d.delta;
          h.onText(d.delta);
        }
        break;
      case 'response.reasoning_summary_part.added':
        if (summaryParts++ > 0) h.onThinking?.('\n\n');
        break;
      case 'response.reasoning_summary_text.delta':
        if (typeof d.delta === 'string') h.onThinking?.(d.delta);
        break;
      case 'response.output_item.added':
        if (d.item?.type === 'web_search_call') h.onStatus?.('Searching the web…');
        break;
      case 'response.output_item.done':
        if (d.item?.type === 'web_search_call') {
          const action = d.item.action;
          const query = action?.query ?? action?.queries?.join('; ');
          if (query) h.onStatus?.(`Searched: ${query}`);
          for (const s of action?.sources ?? []) {
            const src = toSource(s);
            if (src) h.onSource?.(src);
          }
        }
        break;
      case 'response.output_text.annotation.added':
        if (d.annotation?.type === 'url_citation') {
          const src = toSource(d.annotation);
          if (src) h.onSource?.(src);
        }
        break;
      case 'response.completed': {
        const u = d.response?.usage;
        if (u) usage = { input: u.input_tokens, output: u.output_tokens, reasoning: u.output_tokens_details?.reasoning_tokens };
        stopReason = 'completed';
        break;
      }
      case 'response.incomplete': {
        const reason = d.response?.incomplete_details?.reason ?? 'incomplete';
        if (!text && reason === 'max_output_tokens')
          throw new ProviderError('OpenAI used the whole output budget thinking. Raise "Max output tokens" or lower the thinking level.');
        stopReason = reason;
        break;
      }
      case 'response.failed':
        throw new ProviderError(`OpenAI: ${d.response?.error?.message ?? 'the response failed'}`);
      case 'error':
        throw new ProviderError(`OpenAI: ${d.message ?? d.error?.message ?? 'stream error'}`);
    }
  }
  return { text, usage, stopReason };
}

const NON_CHAT = /image|audio|realtime|transcri|tts|embed|moderation|whisper|dall-e|davinci|babbage|live|translate|search|cyber|rosalind/;

export async function listOpenAIModels(apiKey: string): Promise<string[]> {
  const res = await request(`${BASE}/models`, { headers: { Authorization: `Bearer ${apiKey}` } }, 'openai');
  const j: { data?: { id: string; created?: number }[] } = await res.json();
  return (j.data ?? [])
    .filter((m) => /^(gpt-|o\d|chatgpt)/.test(m.id) && !NON_CHAT.test(m.id))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
    .map((m) => m.id);
}

export async function transcribeOpenAI(
  apiKey: string,
  audio: Blob,
  opts: { model: string; language: string; vocabulary: string },
  signal: AbortSignal,
): Promise<string> {
  const form = new FormData();
  form.append('file', audio, 'speech.wav');
  form.append('model', opts.model);
  form.append('response_format', 'json');
  const lang = opts.language.split('-')[0].toLowerCase();
  if (lang) form.append('language', lang);
  const vocab = opts.vocabulary.trim();
  form.append('prompt', `A spoken technical question for an AI assistant.${vocab ? ` Vocabulary: ${vocab}.` : ''}`);
  const res = await request(
    `${BASE}/audio/transcriptions`,
    { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal },
    'openai',
  );
  const j: { text?: unknown } = await res.json();
  return typeof j.text === 'string' ? j.text.trim() : '';
}
