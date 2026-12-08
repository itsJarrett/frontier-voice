export function $<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`Missing element: ${selector}`);
  return el;
}

type Child = Node | string | null | undefined | false;

/** Tiny element factory: props starting with `on` become listeners, `class`/`text`/`html` are special. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'html') el.innerHTML = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (typeof v === 'boolean' || typeof v === 'number') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c != null && c !== false) el.append(c);
  return el;
}

export const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

export function isAbort(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === 'AbortError';
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A controller that aborts when `parent` aborts (but can also be aborted on its own). */
export function childController(parent: AbortSignal): AbortController {
  const c = new AbortController();
  if (parent.aborted) c.abort();
  else parent.addEventListener('abort', () => c.abort(), { once: true });
  return c;
}

/** Reject with AbortError as soon as `signal` aborts, otherwise settle like `p`. */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(abortError());
  signal.addEventListener('abort', onAbort, { once: true });
  p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  return promise;
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(s);
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** "claude-opus-5-5" -> "Claude Opus 5.5", "gpt-6.2-astra" -> "GPT-6.2 Astra", "gemini-4-carbon" -> "Gemini 4 Carbon". */
export function prettyModel(id: string): string {
  const m = id.replace(/^models\//, '').trim();
  const claude = /^claude-([a-z]+)-(\d+)-(\d{1,2})$/i.exec(m);
  if (claude) return `Claude ${cap(claude[1])} ${claude[2]}.${claude[3]}`;
  if (/^gpt-/i.test(m)) {
    const [ver, ...rest] = m.slice(4).split('-');
    return ['GPT-' + ver, ...rest.map(cap)].join(' ');
  }
  if (/^gemini-/i.test(m)) return m.split('-').map(cap).join(' ');
  return m;
}
