import type { SpeechKind } from '../settings';
import { raceAbort } from '../util';
import { silentWavUrl } from './wav';

export interface SpeakerDeps {
  /** Engine used for text queued from now on. */
  kind(): SpeechKind;
  synth(kind: 'openai' | 'gemini', text: string, signal: AbortSignal): Promise<Blob>;
  rate(): number;
  browserVoice(): string;
  lang(): string;
  onError(e: unknown): void;
  onChange(): void;
}

interface Item {
  text: string;
  kind: SpeechKind;
  audio?: Promise<Blob>;
}

/** Chunks synthesized ahead of playback, so cloud TTS latency hides behind the current sentence. */
const PREFETCH = 3;

/**
 * Sequential speech queue. Cloud engines render each chunk to a WAV played through one reusable
 * <audio> element (unlocked once by a tap, and unaffected by the iOS silent switch); the browser
 * engine uses speechSynthesis. A failed cloud chunk is spoken by the browser voice instead.
 */
export class Speaker {
  paused = false;
  private items: Item[] = [];
  private ctrl = new AbortController();
  private generation = 0;
  private busy = false;
  private waiters: (() => void)[] = [];
  private gate: PromiseWithResolvers<void> | null = null;
  private current: { browser: boolean; stop(): void } | null = null;
  /** Chrome garbage-collects in-flight utterances (and drops their `end`) unless referenced. */
  private utterances = new Set<SpeechSynthesisUtterance>();
  private readonly audio = new Audio();
  private unlocked = false;
  private synthWarmed = false;

  constructor(private readonly d: SpeakerDeps) {
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
  }

  /** Something is queued or playing. */
  get active(): boolean {
    return this.busy || this.items.length > 0;
  }

  /** Prime output inside a user gesture; iOS refuses programmatic playback otherwise. */
  unlock(warmSpeechSynthesis: boolean): void {
    if (!this.unlocked && !this.current) {
      this.unlocked = true;
      this.audio.src = silentWavUrl();
      this.audio.play().catch(() => {
        this.unlocked = false;
      });
    }
    if (warmSpeechSynthesis && !this.synthWarmed && 'speechSynthesis' in window) {
      this.synthWarmed = true;
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    }
  }

  speak(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.items.push({ text: t, kind: this.d.kind() });
    this.prefetch();
    if (!this.busy) void this.pump();
  }

  /** Resolves once everything queued so far has played (or was stopped). */
  idle(): Promise<void> {
    if (!this.active) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push(resolve);
    return promise;
  }

  stop(): void {
    this.generation++;
    this.ctrl.abort();
    this.ctrl = new AbortController();
    this.items = [];
    this.current?.stop();
    this.openGate();
    this.flushWaiters();
  }

  /** Hold playback (user started talking over us); `resume()` continues mid-sentence. */
  pause(): void {
    if (this.paused || !this.active) return;
    this.paused = true;
    this.gate = Promise.withResolvers<void>();
    if (this.current?.browser) speechSynthesis.pause();
    else if (this.current) this.audio.pause();
    this.d.onChange();
  }

  resume(): void {
    if (!this.paused) return;
    if (this.current?.browser) speechSynthesis.resume();
    else if (this.current) void this.audio.play().catch(() => {});
    this.openGate();
    this.d.onChange();
  }

  /** Apply a changed speaking rate to the chunk that is playing now. */
  applyRate(): void {
    this.audio.defaultPlaybackRate = this.audio.playbackRate = this.d.rate();
  }

  private openGate(): void {
    this.paused = false;
    this.gate?.resolve();
    this.gate = null;
  }

  private flushWaiters(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private prefetch(): void {
    for (const item of this.items.slice(0, PREFETCH)) {
      if (item.kind === 'browser' || item.audio) continue;
      item.audio = this.d.synth(item.kind, item.text, this.ctrl.signal);
      item.audio.catch(() => {}); // reported when the chunk's turn to play comes
    }
  }

  private async pump(): Promise<void> {
    this.busy = true;
    this.d.onChange();
    while (this.items.length) {
      const generation = this.generation;
      const signal = this.ctrl.signal;
      const item = this.items[0];
      this.prefetch();
      try {
        await this.play(item, signal);
      } catch (e) {
        if (!signal.aborted) {
          this.d.onError(e);
          if (item.kind !== 'browser') await this.playBrowser(item.text, signal);
        }
      }
      // stop() swapped the queue while we played; whatever is queued now is new.
      if (generation === this.generation) this.items.shift();
    }
    this.busy = false;
    this.d.onChange();
    this.flushWaiters();
  }

  private async play(item: Item, signal: AbortSignal): Promise<void> {
    if (this.gate) await this.gate.promise;
    if (signal.aborted) return;
    if (item.kind === 'browser') return this.playBrowser(item.text, signal);
    const blob = await raceAbort(item.audio ?? this.d.synth(item.kind, item.text, signal), signal);
    if (this.gate) await this.gate.promise;
    if (signal.aborted) return;
    await this.playBlob(blob, signal);
  }

  private playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const a = this.audio;
    const url = URL.createObjectURL(blob);
    const cleanup = () => {
      a.removeEventListener('ended', onEnded);
      a.removeEventListener('error', onError);
      signal.removeEventListener('abort', stop);
      this.current = null;
      URL.revokeObjectURL(url);
    };
    const onEnded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('audio playback failed'));
    };
    const stop = () => {
      a.pause();
      cleanup();
      resolve();
    };
    a.addEventListener('ended', onEnded);
    a.addEventListener('error', onError);
    signal.addEventListener('abort', stop, { once: true });
    this.current = { browser: false, stop };
    a.src = url;
    this.applyRate();
    a.play().catch((e: unknown) => {
      cleanup();
      reject(e);
    });
    return promise;
  }

  private playBrowser(text: string, signal: AbortSignal): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    if (!('speechSynthesis' in window) || signal.aborted) {
      resolve();
      return promise;
    }
    const u = new SpeechSynthesisUtterance(text);
    u.rate = this.d.rate();
    u.lang = this.d.lang();
    const name = this.d.browserVoice();
    const voice = name ? speechSynthesis.getVoices().find((v) => v.name === name) : undefined;
    if (voice) u.voice = voice;
    let watchdog = 0;
    const finish = () => {
      clearTimeout(watchdog);
      this.utterances.delete(u);
      signal.removeEventListener('abort', stop);
      this.current = null;
      resolve();
    };
    const stop = () => {
      speechSynthesis.cancel();
      finish();
    };
    // Some engines never fire `end`; never let one lost event wedge the queue.
    watchdog = window.setTimeout(finish, 8000 + (text.length / 10 / u.rate) * 2000);
    u.onend = finish;
    u.onerror = finish;
    this.utterances.add(u);
    signal.addEventListener('abort', stop, { once: true });
    this.current = { browser: true, stop };
    speechSynthesis.speak(u);
    return promise;
  }
}
