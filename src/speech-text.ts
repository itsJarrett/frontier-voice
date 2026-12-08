/**
 * Streaming markdown -> speakable text. Models stream markdown token by token; we want to start
 * talking at the first full sentence, never read code/tables aloud, and hand TTS chunks that are
 * long enough for natural prosody but short enough for low latency.
 */

const CODE_LANG: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', typescript: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript',
  javascript: 'JavaScript', mjs: 'JavaScript', py: 'Python', python: 'Python', rs: 'Rust', rust: 'Rust',
  go: 'Go', golang: 'Go', java: 'Java', kt: 'Kotlin', kotlin: 'Kotlin', swift: 'Swift', c: 'C', h: 'C',
  cpp: 'C++', 'c++': 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', csharp: 'C#', rb: 'Ruby', ruby: 'Ruby',
  php: 'PHP', sh: 'shell', bash: 'shell', zsh: 'shell', shell: 'shell', console: 'shell', ps1: 'PowerShell',
  powershell: 'PowerShell', sql: 'SQL', json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', html: 'HTML',
  css: 'CSS', xml: 'XML', dockerfile: 'Dockerfile', hcl: 'Terraform', tf: 'Terraform', lua: 'Lua',
  scala: 'Scala', hs: 'Haskell', haskell: 'Haskell', ex: 'Elixir', elixir: 'Elixir', zig: 'Zig',
  dart: 'Dart', r: 'R', proto: 'protobuf', graphql: 'GraphQL', diff: 'diff', mermaid: 'diagram',
};

const ABBREVIATION = /(?:\b(?:e\.g|i\.e|etc|vs|cf|al|approx|incl|mr|mrs|ms|dr|prof|sr|jr|st|no|vol|fig|eq|ver|v)|\b[A-Z])\.$/i;
const CLOSERS = /["'\u201d\u2019)\]]+$/;
const HTML_TAG = /<\/?(?:br|p|div|span|sup|sub|b|i|em|strong|code|kbd|a|u|s|small|mark|details|summary|ul|ol|li)\b[^>]*>/gi;

/** Index just past the last sentence end in raw markdown that is safe to speak, or -1. */
export function lastSentenceEnd(s: string): number {
  const re = /[.!?]+["'\u201d\u2019)\]]*(?=\s)/g;
  let last = -1;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const end = m.index + m[0].length;
    const head = s.slice(0, end);
    if (ABBREVIATION.test(head.replace(CLOSERS, ''))) continue;
    if ((head.match(/`/g)?.length ?? 0) % 2) continue; // inside inline code
    if ((head.match(/\[/g)?.length ?? 0) > (head.match(/\]/g)?.length ?? 0)) continue; // inside link text
    last = end;
  }
  return last;
}

/** Strip inline markdown and replace symbols TTS engines read badly. */
export function inlineToSpeech(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s*\(\s*\[[^\]]+\]\([^)]*\)\s*\)/g, '') // "([source](url))" citations
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(HTML_TAG, ' ')
    .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, '$1')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[\s(])[*_](?=\S)([^*_\n]+?)(?<=\S)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\$\$?([^$\n]+?)\$\$?/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|$])/g, '$1')
    .replace(/\s*<->\s*/g, ' to and from ')
    .replace(/\s*(?:->|\u2192)\s*/g, ' to ')
    .replace(/\be\.g\.,?/gi, 'for example,')
    .replace(/\bi\.e\.,?/gi, 'that is,')
    .replace(/\betc\./gi, 'etcetera.')
    .replace(/\bvs\.?(?=\s)/gi, 'versus')
    .replace(/\u2248/g, ' approximately ')
    .replace(/\u2264/g, ' less than or equal to ')
    .replace(/\u2265/g, ' greater than or equal to ')
    .replace(/\u2260/g, ' not equal to ')
    .replace(/\u00d7/g, ' times ')
    .replace(/\*\*|__/g, '')
    .replace(/[ \t]{2,}/g, ' ');
}

/** Remove block-level line markers (headings, bullets, quotes); keep list numbers. */
export function stripLinePrefix(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*(?:>\s?)+/, '')
    .replace(/^\s*[-*+\u2022]\s+\[[ xX]\]\s+/, '')
    .replace(/^\s*[-*+\u2022]\s+/, '')
    .replace(/^\s*(\d{1,3})[.)]\s+/, '$1. ');
}

/** Sentence and paragraph boundaries in already-speakable text. */
function boundaries(text: string): number[] {
  const out: number[] = [];
  const re = /\n+|[.!?]+["'\u201d\u2019)\]]*(?=\s|$)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + m[0].length;
    if (m[0][0] !== '\n' && ABBREVIATION.test(text.slice(Math.max(0, end - 10), end).replace(CLOSERS, ''))) continue;
    out.push(end);
  }
  return out;
}

export interface ChunkSizes {
  /** Minimum length of the first chunk (latency matters most here). */
  first: number;
  /** Minimum length of later chunks. */
  min: number;
  /** Hard maximum before forcing a break at a comma or space. */
  max: number;
}

export class SpeechStream {
  private raw = '';
  private atLineStart = true;
  private block: 'none' | 'fence' | 'math' = 'none';
  private fence = '';
  private inTable = false;
  private lineIsItem = false;
  private pending = '';
  private emitted = 0;

  constructor(private readonly sizes: ChunkSizes = { first: 24, min: 90, max: 320 }) {}

  /** Feed a markdown delta; returns chunks ready to speak. */
  push(delta: string): string[] {
    this.raw += delta;
    this.consume(false);
    return this.cut(false);
  }

  /** End of stream: flush everything. */
  end(): string[] {
    this.consume(true);
    return this.cut(true);
  }

  private consume(final: boolean): void {
    for (;;) {
      const nl = this.raw.indexOf('\n');
      if (nl >= 0) {
        const line = this.raw.slice(0, nl);
        this.raw = this.raw.slice(nl + 1);
        this.segment(line, true);
        continue;
      }
      if (final) {
        if (this.raw) this.segment(this.raw, true);
        this.raw = '';
        return;
      }
      // Partial line: speak complete sentences early, unless the line may open a code/table/math block.
      if (this.block !== 'none') return;
      if (this.atLineStart) {
        const t = this.raw.trimStart();
        if (t.length < 4 || /^(```|~~~|\||\$\$)/.test(t)) return;
      }
      const end = lastSentenceEnd(this.raw);
      if (end <= 0) return;
      const head = this.raw.slice(0, end);
      this.raw = this.raw.slice(end);
      this.segment(head, false);
      return;
    }
  }

  private say(text: string): void {
    if (this.pending && !/\s$/.test(this.pending)) this.pending += ' ';
    this.pending += `${text}\n`;
  }

  private paragraph(): void {
    if (this.pending && !this.pending.endsWith('\n')) this.pending += '\n';
  }

  private segment(text: string, endsLine: boolean): void {
    if (this.atLineStart) {
      const t = text.trim();
      const fence = /^(`{3,}|~{3,})(.*)$/.exec(t);
      if (this.block === 'fence') {
        if (fence && fence[1].startsWith(this.fence) && !fence[2].trim()) this.block = 'none';
        return;
      }
      if (this.block === 'math') {
        if (t.endsWith('$$')) this.block = 'none';
        return;
      }
      if (fence) {
        this.block = 'fence';
        this.fence = fence[1];
        this.inTable = false;
        const lang = CODE_LANG[fence[2].trim().split(/\s+/)[0].toLowerCase()];
        this.say(lang ? `There's a ${lang} snippet on screen.` : `There's a code snippet on screen.`);
        return;
      }
      if (t.startsWith('$$')) {
        if (t === '$$' || !t.slice(2).endsWith('$$')) this.block = 'math';
        this.say(`There's an equation on screen.`);
        return;
      }
      if (t.startsWith('|')) {
        if (!this.inTable) this.say(`There's a table on screen.`);
        this.inTable = true;
        return;
      }
      this.inTable = false;
      if (!t) {
        this.paragraph();
        return;
      }
      if (/^([-*_])(\s*\1){2,}$/.test(t)) return; // horizontal rule
      this.lineIsItem = /^\s*(#{1,6}\s|[-*+\u2022]\s|\d{1,3}[.)]\s|>)/.test(text);
      text = stripLinePrefix(text);
    }
    const spoken = inlineToSpeech(text);
    if (spoken.trim()) {
      if (this.atLineStart && this.pending && !/\s$/.test(this.pending)) this.pending += ' ';
      this.pending += this.atLineStart ? spoken.trimStart() : spoken;
    }
    this.atLineStart = endsLine;
    if (!endsLine) return;
    // List items and headings rarely end in punctuation; give TTS a sentence break.
    if (this.lineIsItem && /[^\s.!?:;,]$/.test(this.pending)) this.pending += '.';
    if (this.pending && !/\s$/.test(this.pending)) this.pending += ' ';
    this.lineIsItem = false;
  }

  private cut(final: boolean): string[] {
    const out: string[] = [];
    while (this.pending.trim()) {
      const text = this.pending;
      const { first, min, max } = this.sizes;
      const floor = this.emitted ? min : first;
      const ends = boundaries(text);
      let at = ends.find((e) => e >= floor && e <= max) ?? -1;
      if (at < 0 && text.length > max) at = ends.filter((e) => e <= max).pop() ?? softBreak(text, max);
      if (at < 0 && final) at = text.length;
      if (at < 0) break;
      const chunk = text.slice(0, at).replace(/\s+/g, ' ').trim();
      this.pending = text.slice(at);
      if (chunk) {
        out.push(chunk);
        this.emitted++;
      }
    }
    if (final) this.pending = '';
    return out;
  }
}

function softBreak(text: string, max: number): number {
  const comma = text.lastIndexOf(', ', max);
  if (comma > max / 2) return comma + 2;
  const space = text.lastIndexOf(' ', max);
  return space > 0 ? space + 1 : max;
}

/** Whole-text conversion, for replaying a stored answer. */
export function toSpeechChunks(markdown: string): string[] {
  const s = new SpeechStream();
  return [...s.push(markdown), ...s.end()];
}
