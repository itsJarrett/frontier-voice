import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHandlers, ChatRequest } from './types';

/** An SSE response delivered in small, arbitrary byte slices, like a real network stream. */
function sse(events: unknown[], slice = 7): Response {
  const bytes = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += slice) c.enqueue(bytes.slice(i, i + slice));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function request(over: Partial<ChatRequest>): ChatRequest {
  return {
    provider: 'openai',
    apiKey: 'test-key',
    model: 'gpt-6.2-astra',
    system: 'be precise',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'follow-up' },
    ],
    thinking: 'high',
    webSearch: true,
    showThinking: true,
    maxTokens: 32000,
    signal: new AbortController().signal,
    ...over,
  };
}

function collector() {
  const got = { text: '', thinking: '', status: [] as string[], sources: [] as string[], widget: '' };
  const handlers: ChatHandlers = {
    onText: (d) => (got.text += d),
    onThinking: (d) => (got.thinking += d),
    onStatus: (s) => got.status.push(s),
    onSource: (s) => got.sources.push(s.url),
    onSearchWidget: (html) => (got.widget = html),
  };
  return { got, handlers };
}

const fetchMock = vi.fn<typeof fetch>();
const sentBody = (call: number) => JSON.parse(String(fetchMock.mock.calls[call][1]?.body));
const sentHeaders = (call: number) => fetchMock.mock.calls[call][1]?.headers as Record<string, string>;

beforeEach(() => {
  vi.resetModules();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

/**
 * A fresh module graph per test: provider modules keep per-session state (OpenAI remembers a
 * refused reasoning summary), so a static import would leak that state between tests.
 */
async function freshStreamChat() {
  return (await import('./index')).streamChat;
}

afterEach(() => vi.unstubAllGlobals());

describe('OpenAI Responses stream', () => {
  const events = [
    { type: 'response.created', response: {} },
    { type: 'response.reasoning_summary_part.added' },
    { type: 'response.reasoning_summary_text.delta', delta: 'Weighing options' },
    { type: 'response.output_item.added', item: { type: 'web_search_call' } },
    { type: 'response.output_item.done', item: { type: 'web_search_call', action: { query: 'raft election', sources: [{ url: 'https://raft.github.io' }] } } },
    { type: 'response.output_text.delta', delta: 'Raft uses ' },
    { type: 'response.output_text.delta', delta: 'randomized timeouts.' },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 50, output_tokens_details: { reasoning_tokens: 30 } } } },
  ];

  it('sends effort, summaries, web search and stateless history; streams text, thinking and sources', async () => {
    fetchMock.mockResolvedValueOnce(sse(events));
    const streamChat = await freshStreamChat();
    const { got, handlers } = collector();
    const result = await streamChat(request({}), handlers);

    const body = sentBody(0);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses');
    expect(body).toMatchObject({
      model: 'gpt-6.2-astra',
      stream: true,
      store: false,
      instructions: 'be precise',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [{ type: 'web_search' }],
      max_output_tokens: 32000,
    });
    expect(body.input).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'follow-up' },
    ]);
    expect(result.text).toBe('Raft uses randomized timeouts.');
    expect(got.text).toBe(result.text);
    expect(got.thinking).toBe('Weighing options');
    expect(got.status).toEqual(['Searching the web…', 'Searched: raft election']);
    expect(got.sources).toEqual(['https://raft.github.io']);
    expect(result.usage).toEqual({ input: 10, output: 50, reasoning: 30 });
  });

  it('retries without reasoning summaries when the organization is not verified, and remembers', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Your organization must be verified to generate reasoning summaries.' } }), { status: 400 }),
      )
      .mockResolvedValueOnce(sse(events))
      .mockResolvedValueOnce(sse(events));
    const streamChat = await freshStreamChat();
    expect((await streamChat(request({}), collector().handlers)).text).toBe('Raft uses randomized timeouts.');
    await streamChat(request({}), collector().handlers);
    expect(sentBody(0).reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(sentBody(1).reasoning).toEqual({ effort: 'high' });
    expect(sentBody(2).reasoning).toEqual({ effort: 'high' });
  });

  it('reports a budget exhausted by thinking instead of returning silence', async () => {
    fetchMock.mockResolvedValueOnce(sse([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }]));
    const streamChat = await freshStreamChat();
    await expect(streamChat(request({ thinking: 'max' }), collector().handlers)).rejects.toThrow(/output budget/);
  });
});

describe('Anthropic Messages stream', () => {
  const first = [
    { type: 'message_start', message: { usage: { input_tokens: 25 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Need sources.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"raft ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'timeouts"}' } },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'content_block_start',
      index: 2,
      content_block: {
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_1',
        content: [{ type: 'web_search_result', url: 'https://raft.github.io', title: 'Raft', encrypted_content: 'enc' }],
      },
    },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Raft uses ' } },
    { type: 'content_block_stop', index: 3 },
    { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 40, server_tool_use: { web_search_requests: 1 } } },
    { type: 'message_stop' },
  ];
  const second = [
    { type: 'message_start', message: { usage: { input_tokens: 90 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'randomized timeouts.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  ];

  it('sends browser headers, effort and web search; continues a pause_turn with the exact blocks', async () => {
    fetchMock.mockResolvedValueOnce(sse(first)).mockResolvedValueOnce(sse(second));
    const streamChat = await freshStreamChat();
    const { got, handlers } = collector();
    const result = await streamChat(request({ provider: 'anthropic', model: 'claude-opus-5-5' }), handlers);

    expect(sentHeaders(0)).toMatchObject({ 'x-api-key': 'test-key', 'anthropic-dangerous-direct-browser-access': 'true' });
    expect(sentBody(0)).toMatchObject({
      model: 'claude-opus-5-5',
      system: 'be precise',
      max_tokens: 32000,
      stream: true,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'high' },
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    });
    const continued = sentBody(1).messages;
    expect(continued).toHaveLength(4);
    expect(continued[3]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Need sources.', signature: 'sig123' },
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'raft timeouts' } },
        first[9].content_block,
        { type: 'text', text: 'Raft uses ' },
      ],
    });
    expect(result.text).toBe('Raft uses randomized timeouts.');
    expect(got.thinking).toBe('Need sources.');
    expect(got.status).toEqual(['Searching the web…', 'Searching: raft timeouts']);
    expect(got.sources).toEqual(['https://raft.github.io']);
    expect(result.usage).toMatchObject({ input: 115, output: 52, searches: 1 });
  });

  it('surfaces mid-stream errors', async () => {
    fetchMock.mockResolvedValueOnce(sse([{ type: 'message_start', message: {} }, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]));
    const streamChat = await freshStreamChat();
    await expect(streamChat(request({ provider: 'anthropic', model: 'claude-haiku-5-5' }), collector().handlers)).rejects.toThrow(
      'Anthropic: Overloaded (overloaded_error)',
    );
  });

  it('turns thinking off on Haiku without sending a display mode', async () => {
    fetchMock.mockResolvedValueOnce(sse(second));
    const streamChat = await freshStreamChat();
    await streamChat(request({ provider: 'anthropic', model: 'claude-haiku-5-5', thinking: 'off', webSearch: false }), collector().handlers);
    expect(sentBody(0).thinking).toEqual({ type: 'disabled' });
    expect(sentBody(0).output_config).toEqual({ effort: 'low' });
    expect(sentBody(0).tools).toBeUndefined();
  });
});

describe('Gemini streamGenerateContent', () => {
  it('maps roles and thinking level, streams thoughts apart from text, and reports grounding', async () => {
    fetchMock.mockResolvedValueOnce(
      sse([
        { candidates: [{ content: { role: 'model', parts: [{ text: 'Checking the paper.', thought: true }] } }] },
        {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Raft uses randomized timeouts.' }] },
              groundingMetadata: {
                webSearchQueries: ['raft election timeout'],
                groundingChunks: [{ web: { uri: 'https://raft.github.io', title: 'raft.github.io' } }],
                searchEntryPoint: { renderedContent: '<div>chips</div>' },
              },
            },
          ],
        },
        { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 9, thoughtsTokenCount: 30 } },
      ]),
    );
    const streamChat = await freshStreamChat();
    const { got, handlers } = collector();
    const result = await streamChat(request({ provider: 'gemini', model: 'gemini-4-neon', thinking: 'max' }), handlers);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
    );
    expect(sentHeaders(0)).toMatchObject({ 'x-goog-api-key': 'test-key' });
    const body = sentBody(0);
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user']);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be precise' }] });
    expect(body.generationConfig).toEqual({ maxOutputTokens: 32000, thinkingConfig: { thinkingLevel: 'xhigh', includeThoughts: true } });
    expect(body.tools).toEqual([{ google_search: {} }]);
    expect(result.text).toBe('Raft uses randomized timeouts.');
    expect(got.thinking).toBe('Checking the paper.');
    expect(got.status).toEqual(['Searched: raft election timeout']);
    expect(got.sources).toEqual(['https://raft.github.io']);
    expect(got.widget).toBe('<div>chips</div>');
    expect(result.usage).toEqual({ input: 7, output: 9, reasoning: 30 });
  });

  it('explains an answer swallowed by the token limit', async () => {
    fetchMock.mockResolvedValueOnce(sse([{ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }] }, finishReason: 'MAX_TOKENS' }] }]));
    const streamChat = await freshStreamChat();
    await expect(streamChat(request({ provider: 'gemini', model: 'gemini-4-carbon' }), collector().handlers)).rejects.toThrow(/output budget/);
  });
});
