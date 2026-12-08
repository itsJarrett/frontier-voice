import { setAudioSession } from './session';
import { Vad, type VadConfig, type VadEvent } from './vad';
import { downsample, floatToWav } from './wav';

const FRAME = 1024;
const PREROLL_MS = 350;
const STT_RATE = 16000;
/** Trailing silence kept on an utterance so the recognizer hears a natural ending. */
const KEEP_TAIL_MS = 300;

const WORKLET_SOURCE = `
class FVCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${FRAME}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === ${FRAME}) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(${FRAME});
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('fv-capture', FVCapture);
`;

export interface MicEvents {
  speechStart(): void;
  speechEnd(wav: Blob, durationMs: number): void;
  speechCancel(): void;
  level(db: number, threshold: number, speaking: boolean): void;
  /** The capture track ended underneath us (OS took the mic, page hidden, ...). */
  lost(): void;
}

/** The audio context could not start without a fresh tap (iOS after backgrounding). */
export class NeedsGestureError extends Error {
  constructor() {
    super('Tap to resume audio');
    this.name = 'NeedsGestureError';
  }
}

/** Microphone capture + VAD segmentation. Emits one 16 kHz WAV per utterance. */
export class Mic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private nodes: AudioNode[] = [];
  private worklet: Promise<boolean> | null = null;
  private opening: Promise<void> | null = null;
  private vad: Vad | null = null;
  private armed = false;
  private preroll: Float32Array[] = [];
  private segment: Float32Array[] | null = null;
  private hp = { x: 0, y: 0, a: 0 };

  constructor(
    private readonly ev: MicEvents,
    private readonly cfg: () => VadConfig,
  ) {}

  get active(): boolean {
    return this.stream !== null;
  }

  /** True when the capture track is live and not muted by the OS. */
  get healthy(): boolean {
    const track = this.stream?.getAudioTracks()[0];
    return !!track && track.readyState === 'live' && !track.muted;
  }

  /** Create/resume the AudioContext; call from a user gesture so iOS lets audio run. */
  async unlock(): Promise<void> {
    this.ctx ??= new AudioContext({ latencyHint: 'interactive' });
    if ((this.ctx.state as string) !== 'running') await this.ctx.resume();
  }

  start(): Promise<void> {
    if (this.stream) return Promise.resolve();
    this.opening ??= this.open().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  stop(): void {
    this.disarm();
    for (const n of this.nodes) n.disconnect();
    this.nodes = [];
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  async restart(): Promise<void> {
    this.stop();
    await this.start();
  }

  arm(): void {
    this.armed = true;
  }

  disarm(): void {
    this.armed = false;
    if (this.segment) {
      this.segment = null;
      this.vad?.reset();
    }
  }

  get hearing(): boolean {
    return this.segment !== null;
  }

  /** End the current utterance now (user tapped while talking). */
  forceEnd(): void {
    if (!this.segment) return;
    this.vad?.reset();
    this.finish(0);
  }

  private async open(): Promise<void> {
    const ctx = (this.ctx ??= new AudioContext({ latencyHint: 'interactive' }));
    if ((ctx.state as string) !== 'running') {
      const timeout = Promise.withResolvers<void>();
      setTimeout(timeout.resolve, 1500);
      await Promise.race([ctx.resume(), timeout.promise]);
      if ((ctx.state as string) !== 'running') throw new NeedsGestureError();
    }
    // Capture is refused while the page's audio session is a playback-only type.
    setAudioSession('play-and-record');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', () => {
      if (this.stream !== stream) return;
      this.stop();
      this.ev.lost();
    });
    this.stream = stream;

    if (!this.vad || Math.abs(this.vad.frameMs - (FRAME / ctx.sampleRate) * 1000) > 0.01)
      this.vad = new Vad((FRAME / ctx.sampleRate) * 1000);
    const rc = 1 / (2 * Math.PI * 150);
    this.hp = { x: 0, y: 0, a: rc / (rc + 1 / ctx.sampleRate) };
    this.preroll = [];
    this.segment = null;

    const source = ctx.createMediaStreamSource(stream);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    let capture: AudioNode;
    if (await this.loadWorklet(ctx)) {
      const node = new AudioWorkletNode(ctx, 'fv-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      node.port.onmessage = (e: MessageEvent<Float32Array>) => this.onFrame(e.data);
      capture = node;
    } else {
      const node = ctx.createScriptProcessor(FRAME, 1, 1);
      node.onaudioprocess = (e) => this.onFrame(new Float32Array(e.inputBuffer.getChannelData(0)));
      capture = node;
    }
    source.connect(capture);
    capture.connect(sink);
    this.nodes = [source, capture, sink];
  }

  private loadWorklet(ctx: AudioContext): Promise<boolean> {
    this.worklet ??= (async () => {
      if (!ctx.audioWorklet) return false;
      const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
      try {
        await ctx.audioWorklet.addModule(url);
        return true;
      } catch {
        return false;
      } finally {
        URL.revokeObjectURL(url);
      }
    })();
    return this.worklet;
  }

  private onFrame(frame: Float32Array): void {
    const vad = this.vad;
    if (!vad || !this.stream) return;
    // Energy after a one-pole high-pass at ~150 Hz so engine and road rumble don't count as speech.
    let { x, y } = this.hp;
    const a = this.hp.a;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      y = a * (y + frame[i] - x);
      x = frame[i];
      sum += y * y;
    }
    this.hp.x = x;
    this.hp.y = y;
    const db = 10 * Math.log10(sum / frame.length + 1e-12);

    const cfg = this.cfg();
    let event: VadEvent | null = null;
    if (this.armed) event = vad.step(db, cfg);
    else vad.observe(db);

    if (this.segment) {
      this.segment.push(frame);
    } else {
      this.preroll.push(frame);
      if (this.preroll.length > Math.ceil(PREROLL_MS / vad.frameMs)) this.preroll.shift();
    }
    if (event === 'start') {
      this.segment = this.preroll;
      this.preroll = [];
      this.ev.speechStart();
    } else if (event === 'end') {
      this.finish(cfg.silenceMs);
    } else if (event === 'cancel') {
      this.segment = null;
      this.ev.speechCancel();
    }
    this.ev.level(db, vad.threshold(cfg), vad.speaking);
  }

  private finish(trailingSilenceMs: number): void {
    const seg = this.segment;
    this.segment = null;
    if (!seg?.length || !this.ctx || !this.vad) return;
    const drop = Math.max(0, Math.floor((trailingSilenceMs - KEEP_TAIL_MS) / this.vad.frameMs));
    const keep = seg.slice(0, Math.max(1, seg.length - drop));
    const merged = new Float32Array(keep.length * FRAME);
    keep.forEach((f, i) => merged.set(f, i * FRAME));
    const rate = this.ctx.sampleRate;
    const outRate = Math.min(rate, STT_RATE);
    this.ev.speechEnd(floatToWav(downsample(merged, rate, outRate), outRate), (merged.length / rate) * 1000);
  }
}
