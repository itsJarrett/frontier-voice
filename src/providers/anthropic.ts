import { anthropicThinking } from './effort';
import { request } from './http';
import { parseData, readSSE } from './sse';
import { ProviderError, toSource, type ChatHandlers, type ChatRequest, type ChatResult, type Usage } from './types';

const BASE = 'https://api.anthropic.com/v1';

/** Server tool loops can stop with `pause_turn`; we re-send the paused content this many times at most. */
const MAX_CONTINUATIONS = 4;

function headers(apiKey: string): Record<string, string> {
  return {
    'x-api-key': apiKey,
    'anthropic-version': '2026-10-21',
    'anthropic-dangerous-direct-browser-access': 'true',
    'content-type': 'application/json',
  };
}

/** A content block as streamed; unknown fields are kept so it can be sent back verbatim. */
type Block = Record<string, unknown> & {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  input?: unknown;
  citations?: unknown[];
  content?: unknown;
};

/** Messages API stream events, reduced to the fields this app reads. */
interface AnthropicEvent {
  type?: string;
  index?: number;
  message?: { usage?: { input_tokens?: number } };
  content_block?: Block;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    citation?: unknown;
    stop_reason?: string;
  };
  usage?: { output_tokens?: number; server_tool_use?: { web_search_requests?: number } };
  error?: { type?: string; message?: string };
}

export async function streamAnthropic(req: ChatRequest, h: ChatHandlers): Promise<ChatResult> {
  const cfg = anthropicThinking(req.model, req.thinking, req.showThinking);
  const messages: { role: string; content: unknown }[] = req.messages.map((m) => ({ role: m.role, content: m.content }));
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: cfg.budget ? Math.max(req.maxTokens, cfg.budget + 8192) : req.maxTokens,
    stream: true,
    system: req.system,
    messages,
  };
  if (cfg.thinking) body.thinking = cfg.thinking;
  if (cfg.effort) body.output_config = { effort: cfg.effort };
  if (req.webSearch) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }];

  let text = '';
  const usage: Usage = {};
  for (let round = 0; ; round++) {
    const res = await request(
      `${BASE}/messages`,
      { method: 'POST', headers: headers(req.apiKey), body: JSON.stringify(body), signal: req.signal },
      'anthropic',
    );
    // Rebuild every content block so a `pause_turn` continuation can send them back unmodified.
    const blocks: Block[] = [];
    const toolJson = new Map<number, string>();
    let stop = '';
    let roundOutput = 0;
    for await (const ev of readSSE(res)) {
      const d = parseData<AnthropicEvent>(ev);
      if (!d) break;
      const index = d.index ?? -1;
      switch (d.type) {
        case 'message_start':
          usage.input = (usage.input ?? 0) + (d.message?.usage?.input_tokens ?? 0);
          break;
        case 'content_block_start': {
          if (!d.content_block) break;
          const b: Block = { ...d.content_block };
          blocks[index] = b;
          if (b.type === 'server_tool_use') {
            toolJson.set(index, '');
            h.onStatus?.('Searching the web…');
          } else if (b.type === 'web_search_tool_result') {
            if (Array.isArray(b.content)) {
              for (const r of b.content) {
                const src = toSource(r);
                if (src) h.onSource?.(src);
              }
            } else {
              const code = (b.content as { error_code?: string } | undefined)?.error_code;
              if (code) h.onStatus?.(`Web search failed: ${code}`);
            }
          } else if (b.type === 'text' && b.text) {
            text += b.text;
            h.onText(b.text);
          }
          break;
        }
        case 'content_block_delta': {
          const b = blocks[index];
          const delta = d.delta;
          if (!b || !delta) break;
          if (delta.type === 'text_delta' && delta.text) {
            b.text = (b.text ?? '') + delta.text;
            text += delta.text;
            h.onText(delta.text);
          } else if (delta.type === 'thinking_delta' && delta.thinking != null) {
            b.thinking = (b.thinking ?? '') + delta.thinking;
            if (delta.thinking) h.onThinking?.(delta.thinking);
          } else if (delta.type === 'signature_delta') {
            b.signature = delta.signature;
          } else if (delta.type === 'input_json_delta') {
            toolJson.set(index, (toolJson.get(index) ?? '') + (delta.partial_json ?? ''));
          } else if (delta.type === 'citations_delta' && delta.citation) {
            (b.citations ??= []).push(delta.citation);
            const src = toSource(delta.citation);
            if (src) h.onSource?.(src);
          }
          break;
        }
        case 'content_block_stop': {
          const b = blocks[index];
          if (b?.type !== 'server_tool_use') break;
          let input: { query?: unknown } = {};
          try {
            input = JSON.parse(toolJson.get(index) || '{}');
          } catch {
            // keep the empty input; the API reports malformed tool input itself
          }
          b.input = input;
          if (typeof input.query === 'string') h.onStatus?.(`Searching: ${input.query}`);
          break;
        }
        case 'message_delta':
          if (d.delta?.stop_reason) stop = d.delta.stop_reason;
          if (d.usage) {
            roundOutput = d.usage.output_tokens ?? roundOutput;
            usage.searches = d.usage.server_tool_use?.web_search_requests ?? usage.searches;
          }
          break;
        case 'error':
          throw new ProviderError(`Anthropic: ${d.error?.message ?? 'stream error'}${d.error?.type ? ` (${d.error.type})` : ''}`);
      }
    }
    usage.output = (usage.output ?? 0) + roundOutput;
    if (stop === 'pause_turn' && round < MAX_CONTINUATIONS) {
      messages.push({ role: 'assistant', content: blocks.filter(Boolean) });
      continue;
    }
    if (stop === 'max_tokens' && !text)
      throw new ProviderError('Claude used the whole output budget thinking. Raise "Max output tokens" or lower the thinking level.');
    if (stop === 'refusal' && !text) throw new ProviderError('Claude declined to answer that.');
    return { text, usage, stopReason: stop };
  }
}

export async function listAnthropicModels(apiKey: string): Promise<string[]> {
  const res = await request(`${BASE}/models?limit=100`, { headers: headers(apiKey) }, 'anthropic');
  const j: { data?: { id: string }[] } = await res.json();
  return (j.data ?? []).map((m) => m.id);
}
