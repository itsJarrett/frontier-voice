import { REALTIME_TTS_INSTRUCTIONS } from '../prompts';
import { request } from '../providers/http';
import { ProviderError } from '../providers/types';
import { abortError, base64ToBytes, uid } from '../util';
import { pcm16ToWav } from './wav';

export interface RealtimeTtsConfig {
  apiKey: string;
  model: string;
  voice: string;
  style: string;
}

interface Job {
  text: string;
  signal: AbortSignal;
  resolve(audio: Blob): void;
  reject(e: unknown): void;
  eventId: string;
  responseId?: string;
  chunks: Uint8Array[];
  settled: boolean;
}

interface ServerEvent {
  type?: string;
  response_id?: string;
  delta?: unknown;
  response?: { id?: string; status?: string; status_details?: { error?: { message?: string } } };
  error?: { message?: string; event_id?: string };
}

const SAMPLE_RATE = 24000;

/**
 * OpenAI speech output. OpenAI's /v1/audio/speech models shut down on 2027-01-06 and the documented
 * replacement is a Realtime model, so we drive one as a TTS engine: a WebSocket session with turn
 * detection off and one out-of-band audio response per text chunk, rendered to WAV.
 */
export class RealtimeTts {
  private ws: WebSocket | null = null;
  private connecting: Promise<WebSocket> | null = null;
  private signature = '';
  private queue: Job[] = [];
  private active: Job | null = null;
  private cancelEvents = new Set<string>();

  constructor(private readonly cfg: () => RealtimeTtsConfig) {}

  synth(text: string, signal: AbortSignal): Promise<Blob> {
    if (signal.aborted) return Promise.reject(abortError());
    const { promise, resolve, reject } = Promise.withResolvers<Blob>();
    const job: Job = { text, signal, resolve, reject, eventId: `tts_${uid()}`, chunks: [], settled: false };
    signal.addEventListener('abort', () => this.abort(job), { once: true });
    this.queue.push(job);
    void this.pump();
    return promise;
  }

  private settle(job: Job, outcome: { audio: Blob } | { error: unknown }): void {
    if (job.settled) return;
    job.settled = true;
    if ('audio' in outcome) job.resolve(outcome.audio);
    else job.reject(outcome.error);
  }

  private abort(job: Job): void {
    this.settle(job, { error: abortError() });
    const i = this.queue.indexOf(job);
    if (i >= 0) {
      this.queue.splice(i, 1);
    } else if (this.active === job && this.ws?.readyState === WebSocket.OPEN) {
      const eventId = `cancel_${uid()}`;
      this.cancelEvents.add(eventId);
      this.ws.send(JSON.stringify({ type: 'response.cancel', event_id: eventId }));
      // `active` stays set until response.done, so late audio is never mixed into the next chunk.
    }
  }

  private async pump(): Promise<void> {
    if (this.active || !this.queue.length) return;
    const job = this.queue.shift()!;
    this.active = job;
    try {
      const ws = await this.connect();
      if (job.settled) throw abortError();
      ws.send(
        JSON.stringify({
          type: 'response.create',
          event_id: job.eventId,
          response: {
            conversation: 'none',
            output_modalities: ['audio'],
            instructions: this.instructions(),
            input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: job.text }] }],
          },
        }),
      );
    } catch (e) {
      if (this.active === job) this.active = null;
      this.settle(job, { error: e });
      void this.pump();
    }
  }

  private instructions(): string {
    const style = this.cfg().style.trim();
    return style ? `${REALTIME_TTS_INSTRUCTIONS}\nVoice style: ${style}` : REALTIME_TTS_INSTRUCTIONS;
  }

  private connect(): Promise<WebSocket> {
    const cfg = this.cfg();
    const signature = `${cfg.apiKey}\n${cfg.model}\n${cfg.voice}`;
    if (signature === this.signature) {
      if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
      if (this.connecting) return this.connecting;
    }
    // Voice can't change after a session has spoken, so any config change means a new session.
    this.ws?.close();
    this.ws = null;
    this.signature = signature;
    const attempt = this.open(cfg).finally(() => {
      if (this.connecting === attempt) this.connecting = null;
    });
    this.connecting = attempt;
    return attempt;
  }

  private async open(cfg: RealtimeTtsConfig): Promise<WebSocket> {
    const token = await clientSecret(cfg);
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(cfg.model)}`, [
      'realtime',
      `openai-insecure-api-key.${token}`,
    ]);
    const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'session.update',
          event_id: `session_${uid()}`,
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            instructions: REALTIME_TTS_INSTRUCTIONS,
            audio: {
              input: { turn_detection: null },
              output: { voice: cfg.voice, format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
            },
          },
        }),
      );
      this.ws = ws;
      resolve(ws);
    };
    ws.onerror = () => reject(new ProviderError('OpenAI voice: could not open a Realtime session (check the key and model).'));
    ws.onclose = (e) => {
      reject(new ProviderError(`OpenAI voice: Realtime session closed${e.reason ? ` (${e.reason})` : ''}.`));
      if (this.ws === ws) this.ws = null;
      const job = this.active;
      if (!job) return;
      this.active = null;
      this.settle(job, { error: new ProviderError('OpenAI voice: Realtime session closed.') });
      void this.pump();
    };
    ws.onmessage = (e) => this.onEvent(JSON.parse(String(e.data)) as ServerEvent);
    return promise;
  }

  private onEvent(ev: ServerEvent): void {
    const job = this.active;
    switch (ev.type) {
      case 'response.created':
        if (job && !job.responseId) job.responseId = ev.response?.id;
        break;
      case 'response.output_audio.delta':
        if (job && ev.response_id === job.responseId && typeof ev.delta === 'string') job.chunks.push(base64ToBytes(ev.delta));
        break;
      case 'response.done': {
        if (!job || (job.responseId && ev.response?.id !== job.responseId)) break;
        this.active = null;
        if (job.chunks.length) {
          const pcm = new Uint8Array(job.chunks.reduce((n, c) => n + c.byteLength, 0));
          let offset = 0;
          for (const c of job.chunks) {
            pcm.set(c, offset);
            offset += c.byteLength;
          }
          this.settle(job, { audio: pcm16ToWav(pcm, SAMPLE_RATE) });
        } else {
          const why = ev.response?.status_details?.error?.message ?? ev.response?.status ?? 'no audio';
          this.settle(job, { error: new ProviderError(`OpenAI voice produced no audio (${why}).`) });
        }
        void this.pump();
        break;
      }
      case 'error': {
        const ref = ev.error?.event_id;
        if (ref && this.cancelEvents.delete(ref)) break; // cancelling an already-finished response
        const message = `OpenAI voice: ${ev.error?.message ?? 'error'}`;
        if (job && ref === job.eventId) {
          this.active = null;
          this.settle(job, { error: new ProviderError(message) });
          void this.pump();
        } else {
          console.warn(message);
        }
        break;
      }
    }
  }
}

/** Mint a short-lived client secret; fall back to the key itself if the browser blocks the mint. */
async function clientSecret(cfg: RealtimeTtsConfig): Promise<string> {
  try {
    const res = await request(
      'https://api.openai.com/v1/realtime/client_secrets',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expires_after: { anchor: 'created_at', seconds: 600 }, session: { type: 'realtime', model: cfg.model } }),
      },
      'openai',
    );
    const j: { value?: unknown } = await res.json();
    if (typeof j.value === 'string') return j.value;
  } catch (e) {
    // An HTTP status is a real answer (bad key, no model access); only a blocked request falls through.
    if (e instanceof ProviderError && e.status) throw e;
  }
  return cfg.apiKey;
}
