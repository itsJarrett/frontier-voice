import { describe, expect, it } from 'vitest';
import { SpeechStream, toSpeechChunks } from './speech-text';

/** Feed text one character at a time, the worst case for a streaming parser. */
function streamChars(text: string, s = new SpeechStream()): { chunks: string[]; firstAt: number } {
  const chunks: string[] = [];
  let firstAt = -1;
  for (let i = 0; i < text.length; i++) {
    const out = s.push(text[i]);
    if (out.length && firstAt < 0) firstAt = i;
    chunks.push(...out);
  }
  chunks.push(...s.end());
  return { chunks, firstAt };
}

const ANSWER = [
  '## Short answer',
  '',
  'Use **optimistic locking**, e.g. a version column. It costs about 2.5 ms per write.',
  '',
  '- Read the row and its `version`',
  '- Update with `WHERE version = ?`',
  '',
  '```ts',
  'const sql = "UPDATE t SET v = v + 1. WHERE id = ?";',
  'console.log("never read this aloud.");',
  '```',
  '',
  'See [the docs](https://example.com/docs) for details. That is all.',
].join('\n');

describe('SpeechStream', () => {
  it('speaks prose but never code, and announces the snippet', () => {
    const spoken = streamChars(ANSWER).chunks.join(' ');
    expect(spoken).not.toMatch(/console|UPDATE|never read/);
    expect(spoken).toContain("There's a TypeScript snippet on screen.");
    expect(spoken).not.toMatch(/[*`#[\]]|https?:/);
    expect(spoken).toContain('See the docs for details.');
  });

  it('turns list items and headings into sentences and keeps abbreviations and decimals intact', () => {
    const spoken = streamChars(ANSWER).chunks.join(' ');
    expect(spoken).toContain('Short answer.');
    expect(spoken).toContain('Read the row and its version.');
    expect(spoken).toContain('for example, a version column');
    expect(spoken).toContain('about 2.5 ms per write');
  });

  it('starts speaking before the line (let alone the answer) is finished', () => {
    const text = 'The cache is stale because the TTL is wrong. Fix the TTL first, then purge the edge nodes and re-run the job.';
    const { chunks, firstAt } = streamChars(text);
    expect(firstAt).toBeGreaterThan(0);
    expect(firstAt).toBeLessThan(text.indexOf('Fix') + 2);
    expect(chunks[0]).toBe('The cache is stale because the TTL is wrong.');
    expect(chunks.join(' ')).toBe(text);
  });

  it('does not split inside inline code or link text', () => {
    const chunks = toSpeechChunks('Call `obj.method(). then()` now please. Read [part one. part two](https://x.y) carefully here.');
    expect(chunks.join(' ')).toContain('obj.method(). then() now please.');
    expect(chunks.join(' ')).toContain('part one. part two carefully');
  });

  it('caps chunk length for very long sentences', () => {
    const long = `${'word, '.repeat(200)}end.`;
    const { chunks } = streamChars(long);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(320);
  });

  it('announces tables and display math once and skips their contents', () => {
    const spoken = toSpeechChunks('Here.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n$$\nx^2\n$$\n\nDone.').join(' ');
    expect(spoken).toBe("Here. There's a table on screen. There's an equation on screen. Done.");
  });
});
