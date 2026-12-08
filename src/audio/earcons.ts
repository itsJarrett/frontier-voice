import { silentWavUrl, toneWav } from './wav';

const SOUNDS = {
  /** Mic opened / wake phrase heard. */
  listen: [
    { hz: 660, ms: 60 },
    { hz: 880, ms: 80 },
  ],
  /** Utterance captured, or a command acknowledged. */
  ack: [{ hz: 784, ms: 70, gain: 0.18 }],
  /** Handed to the frontier model. */
  think: [
    { hz: 523, ms: 80 },
    { hz: 659, ms: 80 },
    { hz: 784, ms: 120 },
  ],
  /** Frontier answer is arriving. */
  ready: [
    { hz: 988, ms: 70 },
    { hz: 1319, ms: 110 },
  ],
  error: [
    { hz: 330, ms: 120 },
    { hz: 247, ms: 180 },
  ],
} satisfies Record<string, { hz: number; ms: number; gain?: number }[]>;

export type Earcon = keyof typeof SOUNDS;

/** Short UI sounds: in a car you can't watch the screen to know what the app is doing. */
export class Earcons {
  private readonly el = new Audio();
  private readonly urls = new Map<Earcon, string>();
  private unlocked = false;

  unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    this.el.src = silentWavUrl();
    this.el.play().catch(() => {
      this.unlocked = false;
    });
  }

  play(name: Earcon): void {
    let url = this.urls.get(name);
    if (!url) {
      url = URL.createObjectURL(toneWav(SOUNDS[name]));
      this.urls.set(name, url);
    }
    this.el.src = url;
    this.el.play().catch(() => {});
  }
}
