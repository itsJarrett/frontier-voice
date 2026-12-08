import { describe, expect, it } from 'vitest';
import { SSEParser, readSSE, type SSEEvent } from './sse';

function parseAll(chunks: string[]): SSEEvent[] {
  const out: SSEEvent[] = [];
  const p = new SSEParser((e) => out.push(e));
  for (const c of chunks) p.push(c);
  p.end();
  return out;
}

describe('SSEParser', () => {
  const stream = 'event: a\r\ndata: {"x":1}\r\n\r\n: keep-alive\r\ndata: line1\r\ndata: line2\r\n\r\ndata: last';

  it('yields the same events however the stream is split, including CRLF across chunks', () => {
    const expected = [
      { event: 'a', data: '{"x":1}' },
      { event: 'message', data: 'line1\nline2' },
      { event: 'message', data: 'last' },
    ];
    expect(parseAll([stream])).toEqual(expected);
    for (let cut = 1; cut < stream.length; cut++) expect(parseAll([stream.slice(0, cut), stream.slice(cut)])).toEqual(expected);
    expect(parseAll(stream.split(''))).toEqual(expected);
  });

  it('reads a fetch body whose multi-byte characters are split across network chunks', async () => {
    const bytes = new TextEncoder().encode('data: héllo — ✓\n\ndata: [DONE]\n\n');
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3));
        c.close();
      },
    });
    const events: string[] = [];
    for await (const e of readSSE(new Response(body))) events.push(e.data);
    expect(events).toEqual(['héllo — ✓', '[DONE]']);
  });
});
