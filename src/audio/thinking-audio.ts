import type { Settings } from '../settings';
import type { AppleMusic } from './apple-music';
import { setAudioSession } from './session';
import { silentWavUrl, toneWav } from './wav';

type Playing = 'tone' | 'stream' | 'applemusic' | null;

/** What plays while the frontier model thinks: nothing, a soft pulse, Apple Music, a stream, or the user's own app. */
export class ThinkingAudio {
  private readonly tone = new Audio();
  private readonly stream = new Audio();
  private toneUrl: string | null = null;
  private playing: Playing = null;
  private session = 0;
  private unlocked = false;

  constructor(
    private readonly settings: () => Settings,
    private readonly music: AppleMusic,
  ) {
    this.tone.loop = true;
  }

  /** Music modes close the mic while thinking: capture would pause or degrade the music on iOS. */
  get releasesMic(): boolean {
    const mode = this.settings().thinkingAudio.mode;
    return mode === 'applemusic' || mode === 'stream' || mode === 'release';
  }

  /** The pulse tone is audible through the mic, so the VAD should be stricter. */
  get audible(): boolean {
    return this.playing === 'tone';
  }

  unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    for (const el of [this.tone, this.stream]) {
      el.src = silentWavUrl();
      el.play().catch(() => {
        this.unlocked = false;
      });
    }
  }

  async start(): Promise<void> {
    const id = ++this.session;
    let started: Playing;
    try {
      started = await this.begin();
    } catch (e) {
      // A play() interrupted by stop() rejects too; only report failures of the live session.
      if (id !== this.session) return;
      this.halt();
      throw e;
    }
    // stop() ran while playback was starting: stop what just began.
    if (id !== this.session) {
      this.playing = started;
      this.halt();
    }
  }

  private async begin(): Promise<Playing> {
    const { mode, streamUrl, musicToken, playlistId } = this.settings().thinkingAudio;
    switch (mode) {
      case 'silent':
        return null;
      case 'release':
        // Hand audio focus back so the user's own music app can play while we wait.
        setAudioSession('ambient');
        return null;
      case 'tone':
        // A soft two-note pulse every ~2.5 s: "still working".
        this.toneUrl ??= URL.createObjectURL(
          toneWav([
            { hz: 392, ms: 140, gain: 0.07 },
            { hz: 523, ms: 180, gain: 0.06 },
            { hz: 0, ms: 2200 },
          ]),
        );
        this.playing = 'tone';
        this.tone.src = this.toneUrl;
        await this.tone.play();
        return 'tone';
      case 'stream':
        if (!streamUrl) throw new Error('Set a stream URL in Settings › While thinking.');
        setAudioSession('playback');
        this.playing = 'stream';
        this.stream.src = streamUrl;
        await this.stream.play();
        return 'stream';
      case 'applemusic':
        setAudioSession('playback');
        this.playing = 'applemusic';
        await this.music.play(musicToken, playlistId);
        return 'applemusic';
    }
  }

  stop(): void {
    this.session++;
    this.halt();
  }

  private halt(): void {
    const was = this.playing;
    this.playing = null;
    if (was === 'tone') this.tone.pause();
    if (was === 'applemusic') this.music.pause();
    if (was === 'stream') {
      this.stream.pause();
      // Drop the live connection instead of buffering a radio stream in the background.
      this.stream.removeAttribute('src');
      this.stream.load();
    }
  }
}
