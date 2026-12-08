export interface VadConfig {
  /** Trailing silence that ends an utterance. */
  silenceMs: number;
  /** 0 (needs loud speech) .. 1 (triggers on quiet speech). */
  sensitivity: number;
  /** Stricter onset while the app is making sound (barge-in), to ride out echo residue. */
  strict: boolean;
}

export type VadEvent = 'start' | 'end' | 'cancel';

const HISTORY_MS = 2000;
const MAX_UTTERANCE_MS = 120_000;
const MIN_VOICED_MS = 350;

/**
 * Energy VAD with a minimum-statistics noise floor: the floor tracks the 10th percentile of the
 * last two seconds of frame energy, so it follows road noise but not speech (which has gaps).
 */
export class Vad {
  speaking = false;
  floor = -60;
  private history: number[] = [];
  private readonly historyLen: number;
  private frames = 0;
  private onsetMs = 0;
  private voicedMs = 0;
  private silentMs = 0;
  private totalMs = 0;

  constructor(readonly frameMs: number) {
    this.historyLen = Math.max(20, Math.round(HISTORY_MS / frameMs));
  }

  margin(c: VadConfig): number {
    return 16 - 10 * Math.min(1, Math.max(0, c.sensitivity)) + (c.strict ? 6 : 0);
  }

  threshold(c: VadConfig): number {
    return this.floor + this.margin(c);
  }

  /** Update the noise floor without detecting speech. */
  observe(db: number): void {
    this.frames++;
    this.history.push(db);
    if (this.history.length > this.historyLen) this.history.shift();
    const sorted = [...this.history].sort((a, b) => a - b);
    const p10 = sorted[Math.floor(sorted.length * 0.1)];
    if (this.frames <= 10) this.floor = p10;
    else this.floor += (p10 - this.floor) * (p10 < this.floor ? 0.3 : this.speaking ? 0.01 : 0.03);
    this.floor = Math.min(-25, Math.max(-85, this.floor));
  }

  step(db: number, c: VadConfig): VadEvent | null {
    this.observe(db);
    const fm = this.frameMs;
    if (!this.speaking) {
      this.onsetMs = db > this.threshold(c) ? this.onsetMs + fm : Math.max(0, this.onsetMs - fm);
      if (this.frames > 10 && this.onsetMs >= (c.strict ? 260 : 130)) {
        this.speaking = true;
        this.voicedMs = this.onsetMs;
        this.totalMs = this.onsetMs;
        this.silentMs = 0;
        this.onsetMs = 0;
        return 'start';
      }
      return null;
    }
    this.totalMs += fm;
    if (db > this.floor + this.margin(c) * 0.55) {
      this.voicedMs += fm;
      this.silentMs = 0;
    } else {
      this.silentMs += fm;
    }
    if (this.silentMs >= c.silenceMs || this.totalMs >= MAX_UTTERANCE_MS) {
      const ok = this.voicedMs >= MIN_VOICED_MS;
      this.reset();
      return ok ? 'end' : 'cancel';
    }
    return null;
  }

  reset(): void {
    this.speaking = false;
    this.onsetMs = 0;
    this.voicedMs = 0;
    this.silentMs = 0;
    this.totalMs = 0;
  }
}
