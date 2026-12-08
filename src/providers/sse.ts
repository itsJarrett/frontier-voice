export interface SSEEvent {
  event: string;
  data: string;
}

/** Incremental Server-Sent Events parser (handles CR, LF, and CRLF split across chunks). */
export class SSEParser {
  private buf = '';
  private skipLF = false;
  private event = '';
  private data: string[] = [];

  constructor(private readonly emit: (e: SSEEvent) => void) {}

  push(chunk: string): void {
    if (this.skipLF && chunk) {
      if (chunk[0] === '\n') chunk = chunk.slice(1);
      this.skipLF = false;
    }
    this.buf += chunk;
    let start = 0;
    for (let i = 0; i < this.buf.length; i++) {
      const c = this.buf.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      this.line(this.buf.slice(start, i));
      if (c === 13) {
        if (i + 1 < this.buf.length) {
          if (this.buf.charCodeAt(i + 1) === 10) i++;
        } else {
          this.skipLF = true;
        }
      }
      start = i + 1;
    }
    this.buf = this.buf.slice(start);
  }

  end(): void {
    if (this.buf) this.line(this.buf);
    this.buf = '';
    this.line('');
  }

  private line(l: string): void {
    if (l === '') {
      if (this.data.length) this.emit({ event: this.event || 'message', data: this.data.join('\n') });
      this.event = '';
      this.data = [];
      return;
    }
    if (l[0] === ':') return;
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? '' : l.slice(i + 1);
    if (value[0] === ' ') value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
  }
}

/** Iterate the SSE events of a streaming fetch Response. Cancels the body if the consumer stops early. */
export async function* readSSE(res: Response): AsyncGenerator<SSEEvent> {
  if (!res.body) throw new Error('Streaming response has no body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue: SSEEvent[] = [];
  const parser = new SSEParser((e) => queue.push(e));
  let finished = false;
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) {
        parser.push(decoder.decode());
        parser.end();
        finished = true;
      } else {
        parser.push(decoder.decode(value, { stream: true }));
      }
      while (queue.length) yield queue.shift()!;
    }
  } finally {
    if (!finished) reader.cancel().catch(() => {});
  }
}

/**
 * Parse one SSE data payload (`[DONE]` sentinels yield null). Callers pass an all-optional event
 * shape and read each field defensively, so API drift degrades to missing text instead of a crash.
 */
export function parseData<T>(e: SSEEvent): T | null {
  if (e.data === '[DONE]') return null;
  return JSON.parse(e.data) as T;
}
