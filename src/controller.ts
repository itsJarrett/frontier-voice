import { AppleMusic } from './audio/apple-music';
import { recognizeOnce } from './audio/browser-stt';
import { Earcons, type Earcon } from './audio/earcons';
import { Mic, NeedsGestureError } from './audio/mic';
import { RealtimeTts } from './audio/realtime-tts';
import { ScreenWakeLock, setAudioSession } from './audio/session';
import { Speaker } from './audio/speaker';
import { ThinkingAudio } from './audio/thinking-audio';
import { matchCommand, routePrefix, stripWake, type CommandKind } from './commands';
import { DIGEST_PROMPT, ESCALATE_TOKEN, escalationAddendum } from './prompts';
import { effectiveThinking, streamChat } from './providers';
import { synthGemini, transcribeGemini } from './providers/gemini';
import { transcribeOpenAI } from './providers/openai';
import type { ChatMessage, Source } from './providers/types';
import { PROVIDER_LABEL, resolveStt, resolveTts, saveSettings, type ProviderId, type Route, type Settings } from './settings';
import { SpeechStream, toSpeechChunks } from './speech-text';
import { childController, clamp, errorMessage, fmtDuration, isAbort, prettyModel, uid } from './util';

export type Phase = 'idle' | 'paused' | 'listening' | 'hearing' | 'transcribing' | 'responding' | 'thinking' | 'speaking';

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  tier?: 'voice' | 'deep';
  provider?: ProviderId;
  model?: string;
  effort?: string;
  web?: boolean;
  ms?: number;
  thinking?: string;
  sources?: Source[];
  /** The user cut this answer off (or it stopped early); models are told so on later turns. */
  interrupted?: boolean;
  error?: string;
}

export interface MessageHandle {
  appendText(delta: string): void;
  appendThinking(delta: string): void;
  setStatus(status: string): void;
  addSource(source: Source): void;
  setSearchWidget(html: string): void;
  finish(message: StoredMessage): void;
  remove(): void;
}

export interface ViewState {
  phase: Phase;
  status: string;
  handsFree: boolean;
}

export interface View {
  render(state: ViewState): void;
  level(db: number, threshold: number, speaking: boolean): void;
  interim(text: string): void;
  addMessage(message: StoredMessage): MessageHandle;
  clearMessages(): void;
  toast(text: string, kind?: 'info' | 'error'): void;
}

interface Turn {
  ctrl: AbortController;
}

const HISTORY_KEY = 'fv.history.v1';
const MAX_STORED_MESSAGES = 200;
const VOICE_MAX_TOKENS = 16000;
const TRANSCRIBE_TIMEOUT_MS = 30_000;

export class Controller {
  readonly music = new AppleMusic();
  history: StoredMessage[] = [];
  handsFree = false;

  private readonly mic: Mic;
  private readonly speaker: Speaker;
  private readonly realtime: RealtimeTts;
  private readonly earcons = new Earcons();
  private readonly thinkingAudio: ThinkingAudio;
  private readonly wakeLock = new ScreenWakeLock();

  private turn: Turn | null = null;
  private turnDone: Promise<void> = Promise.resolve();
  private stage: 'responding' | 'thinking' | null = null;
  private transcribing = 0;
  private listening = false;
  private oneShot = false;
  private needsTap = false;
  private micReleased = false;
  private bargePaused = false;
  private browserLoop = false;
  private browserAbort: AbortController | null = null;
  private sttQueue: Promise<void> = Promise.resolve();
  private lastSpokeAt = -Infinity;
  private strictUntil = 0;
  private thinkStarted = 0;
  private thinkLabel = '';
  private thinkDetail = '';
  /** The answer being streamed or spoken right now (cancelTurn marks it interrupted). */
  private live: { message: StoredMessage; handle: MessageHandle } | null = null;

  constructor(
    private readonly settings: () => Settings,
    private readonly view: View,
  ) {
    const s = settings;
    this.thinkingAudio = new ThinkingAudio(s, this.music);
    this.realtime = new RealtimeTts(() => ({
      apiKey: s().keys.openai,
      model: s().tts.openaiModel,
      voice: s().tts.openaiVoice,
      style: s().tts.style,
    }));
    this.speaker = new Speaker({
      kind: () => resolveTts(s()),
      synth: (kind, text, signal) =>
        kind === 'gemini'
          ? synthGemini(s().keys.gemini, text, { model: s().tts.geminiModel, voice: s().tts.geminiVoice, style: s().tts.style }, signal)
          : this.realtime.synth(text, signal),
      rate: () => s().tts.rate,
      browserVoice: () => s().tts.browserVoice,
      lang: () => s().stt.language,
      onError: (e) => this.view.toast(`Voice output failed, using the browser voice: ${errorMessage(e)}`, 'error'),
      onChange: () => this.onSpeakerChange(),
    });
    this.mic = new Mic(
      {
        speechStart: () => this.onSpeechStart(),
        speechEnd: (wav) => this.onSpeechEnd(wav),
        speechCancel: () => {
          this.resumeAfterBargeIn();
          this.update();
        },
        level: (db, threshold, speaking) => this.view.level(db, threshold, speaking),
        lost: () => {
          this.listening = false;
          this.update();
          if (this.handsFree) void this.ensureListening();
        },
      },
      () => ({
        silenceMs: s().handsFree.silenceMs,
        sensitivity: s().handsFree.sensitivity,
        strict: this.speaker.active || this.thinkingAudio.audible || performance.now() < this.strictUntil,
      }),
    );
    this.history = loadHistory();
    // Hands-free survives reloads, but audio can only restart from a tap.
    this.handsFree = settings().handsFree.enabled;
    this.needsTap = this.handsFree;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.handsFree && !this.mic.healthy) void this.ensureListening();
    });
    // Keeps the thinking timer and the wake-phrase follow-up window fresh on screen.
    window.setInterval(() => this.update(), 1000);
  }

  // ---- user actions ---------------------------------------------------------------------------

  /** Call from every user gesture: iOS only lets audio start (and resume) inside one. */
  unlock(): void {
    this.speaker.unlock(resolveTts(this.settings()) === 'browser');
    this.earcons.unlock();
    this.thinkingAudio.unlock();
    this.mic.unlock().catch(() => {});
  }

  /** The big button: resume, stop, send, or start listening, depending on what's happening. */
  async tap(): Promise<void> {
    this.unlock();
    if (this.needsTap) {
      this.needsTap = false;
      if (this.handsFree && this.settings().handsFree.keepAwake) void this.wakeLock.enable();
      await this.ensureListening();
      return;
    }
    if (this.turn || this.speaker.active) {
      this.cancelTurn();
      this.chime('ack');
      return;
    }
    if (this.mic.hearing) {
      this.mic.forceEnd();
      return;
    }
    if (this.listening) {
      if (this.handsFree) this.view.toast('Listening. Just talk.');
      else this.stopListening();
      return;
    }
    await this.listenOnce();
  }

  async setHandsFree(on: boolean): Promise<void> {
    this.unlock();
    this.needsTap = false;
    const s = this.settings();
    this.handsFree = on;
    s.handsFree.enabled = on;
    saveSettings(s);
    if (on) {
      if (s.handsFree.keepAwake) void this.wakeLock.enable();
      this.chime('listen');
      await this.ensureListening();
    } else {
      this.wakeLock.disable();
      this.stopListening();
    }
    this.update();
  }

  submitText(text: string): void {
    this.unlock();
    void this.handleUtterance(text, 'typed');
  }

  replay(markdown: string): void {
    this.unlock();
    this.cancelTurn();
    this.say(markdown, true);
  }

  /** Settings › Test voice: hear the current speech output settings. */
  speakSample(): void {
    this.unlock();
    this.cancelTurn();
    this.say('This is how answers will sound. Ask me something technical and I will think it through.');
  }

  clearConversation(): void {
    this.cancelTurn();
    this.history = [];
    saveHistory(this.history);
    this.view.clearMessages();
  }

  cancelTurn(): void {
    const turn = this.turn;
    this.turn = null;
    this.stage = null;
    this.bargePaused = false;
    if (this.live) {
      // Synchronously, so the next turn's context already says the user cut this answer off.
      this.live.message.interrupted = true;
      this.live.handle.finish(this.live.message);
      this.live = null;
      saveHistory(this.history);
    }
    turn?.ctrl.abort();
    this.speaker.stop();
    this.thinkingAudio.stop();
    if (this.micReleased) {
      this.micReleased = false;
      if (this.handsFree) void this.ensureListening();
    }
    this.update();
  }

  // ---- listening --------------------------------------------------------------------------------

  private async listenOnce(): Promise<void> {
    const kind = resolveStt(this.settings());
    if (!kind) {
      this.view.toast('No speech recognition available: add an OpenAI or Gemini key, or use Chrome or Safari.', 'error');
      return;
    }
    if (kind === 'browser') {
      const text = await this.browserListen();
      if (text) await this.handleUtterance(text, 'voice');
      return;
    }
    try {
      await this.mic.start();
    } catch (e) {
      this.micError(e);
      return;
    }
    this.oneShot = true;
    this.listening = true;
    this.chime('listen');
    this.update();
  }

  private async ensureListening(): Promise<void> {
    if (!this.handsFree || this.needsTap || this.micReleased) return;
    const kind = resolveStt(this.settings());
    if (!kind) {
      this.view.toast('No speech recognition available: add an OpenAI or Gemini key, or use Chrome or Safari.', 'error');
      return;
    }
    if (kind === 'browser') {
      this.mic.stop();
      void this.runBrowserLoop();
      return;
    }
    try {
      if (this.mic.active && !this.mic.healthy) await this.mic.restart();
      else await this.mic.start();
    } catch (e) {
      this.micError(e);
      return;
    }
    this.listening = true;
    this.update();
  }

  private stopListening(): void {
    this.mic.stop();
    this.browserAbort?.abort();
    this.listening = false;
    this.oneShot = false;
    this.update();
  }

  private micError(e: unknown): void {
    this.listening = false;
    if (e instanceof NeedsGestureError) {
      this.needsTap = true;
    } else {
      const denied = e instanceof DOMException && e.name === 'NotAllowedError';
      this.view.toast(denied ? 'Microphone permission was denied.' : `Microphone error: ${errorMessage(e)}`, 'error');
    }
    this.update();
  }

  /** Hands-free with the browser recognizer: listen, answer, repeat (no barge-in). */
  private async runBrowserLoop(): Promise<void> {
    if (this.browserLoop) return;
    this.browserLoop = true;
    try {
      while (this.handsFree && !this.needsTap && resolveStt(this.settings()) === 'browser') {
        await this.waitUntilQuiet();
        if (!this.handsFree) break;
        const text = await this.browserListen();
        if (text === null) break;
        if (text) await this.handleUtterance(text, 'voice');
        await this.waitUntilQuiet();
      }
    } finally {
      this.browserLoop = false;
    }
  }

  private async waitUntilQuiet(): Promise<void> {
    while (this.turn || this.speaker.active) await Promise.all([this.turnDone, this.speaker.idle()]);
  }

  /** One browser recognition; '' when nothing was heard, null on error/abort. */
  private async browserListen(): Promise<string | null> {
    const ctrl = new AbortController();
    this.browserAbort = ctrl;
    this.listening = true;
    this.update();
    try {
      return await recognizeOnce({ lang: this.settings().stt.language, onInterim: (t) => this.view.interim(t), signal: ctrl.signal });
    } catch (e) {
      if (!isAbort(e)) this.view.toast(errorMessage(e), 'error');
      return null;
    } finally {
      this.browserAbort = null;
      this.listening = false;
      this.view.interim('');
      this.update();
    }
  }

  private onSpeechStart(): void {
    if (this.speaker.active && !this.speaker.paused && this.settings().handsFree.bargeIn) {
      this.speaker.pause();
      this.bargePaused = true;
    }
    this.update();
  }

  private onSpeechEnd(wav: Blob): void {
    if (this.oneShot && !this.handsFree) {
      this.mic.stop();
      this.listening = false;
    }
    this.oneShot = false;
    this.chime('ack');
    this.sttQueue = this.sttQueue.then(() => this.transcribe(wav));
    this.update();
  }

  private resumeAfterBargeIn(): void {
    if (!this.bargePaused) return;
    this.bargePaused = false;
    this.speaker.resume();
  }

  private async transcribe(wav: Blob): Promise<void> {
    const s = this.settings();
    const kind = resolveStt(s);
    if (kind !== 'openai' && kind !== 'gemini') return;
    const opts = {
      model: kind === 'openai' ? s.stt.openaiModel : s.stt.geminiModel,
      language: s.stt.language,
      vocabulary: s.stt.vocabulary,
    };
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), TRANSCRIBE_TIMEOUT_MS);
    this.transcribing++;
    this.update();
    let text: string;
    try {
      text =
        kind === 'openai'
          ? await transcribeOpenAI(s.keys.openai, wav, opts, ctrl.signal)
          : await transcribeGemini(s.keys.gemini, wav, opts, ctrl.signal);
    } catch (e) {
      this.view.toast(`Transcription failed: ${isAbort(e) ? 'timed out' : errorMessage(e)}`, 'error');
      this.resumeAfterBargeIn();
      return;
    } finally {
      clearTimeout(timer);
      this.transcribing--;
      this.update();
    }
    await this.handleUtterance(text, 'voice');
  }

  // ---- routing ----------------------------------------------------------------------------------

  private async handleUtterance(raw: string, origin: 'voice' | 'typed'): Promise<void> {
    let text = raw.trim();
    if (!/[\p{L}\p{N}]/u.test(text)) {
      this.resumeAfterBargeIn();
      return;
    }
    const s = this.settings();
    const wake = s.handsFree.wakePhrase.trim();
    if (origin === 'voice' && this.handsFree && wake) {
      const inConversation = !!this.turn || this.speaker.active || performance.now() - this.lastSpokeAt < s.handsFree.followUpSec * 1000;
      const rest = stripWake(text, wake);
      if (rest === null && !inConversation) {
        this.view.interim(`Ignored (say “${wake}” first): ${text}`);
        this.resumeAfterBargeIn();
        return;
      }
      if (rest !== null) {
        text = rest;
        if (!text) {
          this.resumeAfterBargeIn();
          this.lastSpokeAt = performance.now();
          this.chime('listen');
          this.update();
          return;
        }
      }
    }
    this.view.interim('');

    const command = matchCommand(text);
    if (command) {
      await this.runCommand(command);
      return;
    }
    if (this.stage === 'thinking' && origin === 'voice') {
      // A stray remark mid-drive shouldn't throw away minutes of frontier reasoning.
      this.view.toast('Still thinking. Say “cancel” to stop it.');
      this.resumeAfterBargeIn();
      return;
    }
    const forced = routePrefix(text);
    if (forced?.route === 'deep' && !forced.text) {
      await this.runCommand('deeper');
      return;
    }
    this.startTurn(forced?.text || text, forced?.route);
  }

  private async runCommand(kind: CommandKind): Promise<void> {
    const s = this.settings();
    switch (kind) {
      case 'stop':
        this.cancelTurn();
        this.chime('ack');
        break;
      case 'repeat': {
        const last = this.history.findLast((m) => m.role === 'assistant' && m.text.trim());
        this.cancelTurn();
        this.say(last ? last.text : "There's nothing to repeat yet.", !!last);
        break;
      }
      case 'reset':
        this.clearConversation();
        this.say('Okay, new conversation.');
        break;
      case 'sleep':
        this.cancelTurn();
        this.chime('ack');
        await this.setHandsFree(false);
        break;
      case 'faster':
      case 'slower': {
        s.tts.rate = clamp(Math.round((s.tts.rate + (kind === 'faster' ? 0.1 : -0.1)) * 100) / 100, 0.6, 2);
        saveSettings(s);
        this.speaker.applyRate();
        if (this.speaker.active) {
          this.resumeAfterBargeIn();
          this.chime('ack');
        } else {
          this.say(kind === 'faster' ? 'Faster.' : 'Slower.');
        }
        break;
      }
      case 'deeper':
        this.startTurn('Go deeper on that: give me the detailed, rigorous version.', 'deep');
        break;
    }
    this.update();
  }

  private startTurn(text: string, forced?: Route): void {
    this.cancelTurn();
    const turn: Turn = { ctrl: new AbortController() };
    this.turn = turn;
    this.pushHistory({ id: uid(), role: 'user', text, at: Date.now() });
    this.turnDone = this.runTurn(turn, text, forced ?? this.settings().routing);
  }

  private async runTurn(turn: Turn, text: string, route: Route): Promise<void> {
    try {
      if (route === 'deep' || (await this.runVoice(turn, route === 'auto'))) await this.runDeep(turn, text);
    } catch (e) {
      if (!turn.ctrl.signal.aborted) this.reportError(e);
    } finally {
      if (this.turn === turn) {
        this.turn = null;
        this.stage = null;
        this.thinkingAudio.stop();
        this.lastSpokeAt = performance.now();
        this.micReleased = false;
        if (this.handsFree) void this.ensureListening();
        this.update();
      }
    }
  }

  private keyFor(provider: ProviderId): string {
    const key = this.settings().keys[provider].trim();
    if (!key) throw new Error(`Add your ${PROVIDER_LABEL[provider]} API key in Settings.`);
    return key;
  }

  /** Last N turns as provider-neutral messages, alternating roles, starting with the user. */
  private context(): ChatMessage[] {
    const s = this.settings();
    const usable = this.history.filter((m) => !m.error && m.text.trim()).slice(-Math.max(2, s.historyTurns * 2));
    const out: ChatMessage[] = [];
    for (const m of usable) {
      const content = m.interrupted ? `${m.text}\n\n[The user interrupted here and may not have heard the rest.]` : m.text;
      const prev = out[out.length - 1];
      if (prev?.role === m.role) prev.content += `\n\n${content}`;
      else out.push({ role: m.role, content });
    }
    while (out.length && out[0].role !== 'user') out.shift();
    return out;
  }

  /**
   * The fast voice model answers follow-ups itself, or replies with the escalation token to hand
   * the question to the frontier model. Returns true when it escalated.
   */
  private async runVoice(turn: Turn, allowEscalate: boolean): Promise<boolean> {
    const s = this.settings();
    const slot = s.voice;
    const apiKey = this.keyFor(slot.provider);
    const sub = childController(turn.ctrl.signal);
    const system = s.prompts.voice + (allowEscalate ? escalationAddendum(prettyModel(s.deep.model), s.deep.webSearch) : '');
    const messages = this.context();
    const stored: StoredMessage = {
      id: uid(),
      role: 'assistant',
      text: '',
      at: Date.now(),
      tier: 'voice',
      provider: slot.provider,
      model: slot.model,
      effort: effectiveThinking(slot),
      web: slot.webSearch,
    };
    const speech = new SpeechStream();
    // Assigned inside the stream callback, which control-flow analysis can't see.
    let handle = null as MessageHandle | null;
    let head = '';
    let decided = !allowEscalate;
    let escalated = false;
    const show = (delta: string) => {
      if (!handle) {
        handle = this.view.addMessage(stored);
        this.pushHistory(stored);
        this.live = { message: stored, handle };
      }
      stored.text += delta;
      handle.appendText(delta);
      for (const chunk of speech.push(delta)) this.speaker.speak(chunk);
    };
    const started = performance.now();
    this.stage = 'responding';
    this.update();
    try {
      await streamChat(
        {
          provider: slot.provider,
          apiKey,
          model: slot.model,
          system,
          messages,
          thinking: slot.thinking,
          webSearch: slot.webSearch,
          showThinking: false,
          maxTokens: VOICE_MAX_TOKENS,
          signal: sub.signal,
        },
        {
          onText: (delta) => {
            if (decided) return show(delta);
            head += delta;
            const t = head.trimStart().toUpperCase();
            if (t.startsWith(ESCALATE_TOKEN)) {
              escalated = true;
              sub.abort();
            } else if (t.length >= ESCALATE_TOKEN.length || !ESCALATE_TOKEN.startsWith(t)) {
              decided = true;
              show(head);
            }
          },
          onStatus: (status) => handle?.setStatus(status),
          onSource: (src) => {
            if (!(stored.sources ??= []).some((x) => x.url === src.url)) stored.sources.push(src);
            handle?.addSource(src);
          },
        },
      );
    } catch (e) {
      if (escalated && isAbort(e)) return true;
      if (!stored.text.trim()) {
        handle?.remove();
      } else if (!turn.ctrl.signal.aborted) {
        // Failed mid-answer: keep what arrived, flagged as incomplete.
        stored.interrupted = true;
        handle?.finish(stored);
        saveHistory(this.history);
      }
      throw e;
    }
    if (escalated) return true;
    if (!decided && head.trim()) show(head); // a reply shorter than the token, e.g. "Yes."
    if (stored.text.toUpperCase().includes(ESCALATE_TOKEN)) {
      // Token arrived late ("Sure. [[DEEP]]"): drop the preamble and escalate anyway.
      this.live = null;
      this.speaker.stop();
      handle?.remove();
      this.history = this.history.filter((m) => m !== stored);
      saveHistory(this.history);
      return true;
    }
    for (const chunk of speech.end()) this.speaker.speak(chunk);
    stored.ms = performance.now() - started;
    handle?.finish(stored);
    saveHistory(this.history);
    await this.speaker.idle();
    if (this.live?.message === stored) this.live = null;
    return false;
  }

  /** The frontier model: thinking audio while it works, then its answer spoken as it streams. */
  private async runDeep(turn: Turn, question: string): Promise<void> {
    const s = this.settings();
    const slot = s.deep;
    const apiKey = this.keyFor(slot.provider);
    const signal = turn.ctrl.signal;
    const digest = s.delivery === 'digest';
    const stored: StoredMessage = {
      id: uid(),
      role: 'assistant',
      text: '',
      at: Date.now(),
      tier: 'deep',
      provider: slot.provider,
      model: slot.model,
      effort: effectiveThinking(slot),
      web: slot.webSearch,
    };
    const handle = this.view.addMessage(stored);
    const messages = this.context();
    const speech = new SpeechStream();
    /** Set once the answer is being spoken; the thinking audio must not start after that. */
    let answerSpoken = false;

    this.stage = 'thinking';
    this.thinkStarted = performance.now();
    this.thinkLabel = `${prettyModel(slot.model)} · ${stored.effort}`;
    this.thinkDetail = '';
    this.chime('think');
    this.update();

    // Announce, then start the thinking audio, unless the answer beats us to it.
    void (async () => {
      if (s.announceDeep) {
        this.speaker.speak(`Asking ${prettyModel(slot.model)}.`);
        await this.speaker.idle();
      }
      if (signal.aborted || this.turn !== turn || answerSpoken) return;
      if (this.thinkingAudio.releasesMic) this.releaseMic();
      try {
        await this.thinkingAudio.start();
      } catch (e) {
        this.view.toast(errorMessage(e), 'error');
      }
    })();

    const beginAnswer = () => {
      answerSpoken = true;
      this.thinkingAudio.stop();
      this.restoreMic();
      this.stage = 'responding';
      this.chime('ready');
      this.update();
    };
    let answering = false;

    try {
      const result = await streamChat(
        {
          provider: slot.provider,
          apiKey,
          model: slot.model,
          system: s.prompts.deep,
          messages,
          thinking: slot.thinking,
          webSearch: slot.webSearch,
          showThinking: s.showThinking,
          maxTokens: s.maxOutputTokens,
          signal,
        },
        {
          onText: (delta) => {
            if (!answering) {
              answering = true;
              this.pushHistory(stored);
              this.live = { message: stored, handle };
              this.thinkDetail = '';
              handle.setStatus('');
              if (!digest) beginAnswer();
            }
            stored.text += delta;
            handle.appendText(delta);
            if (!digest) for (const chunk of speech.push(delta)) this.speaker.speak(chunk);
          },
          onThinking: (delta) => {
            stored.thinking = (stored.thinking ?? '') + delta;
            handle.appendThinking(delta);
          },
          onStatus: (status) => {
            this.thinkDetail = status;
            handle.setStatus(status);
            this.update();
          },
          onSource: (src) => {
            if (!(stored.sources ??= []).some((x) => x.url === src.url)) stored.sources.push(src);
            handle.addSource(src);
          },
          onSearchWidget: (html) => handle.setSearchWidget(html),
        },
      );
      if (!result.text.trim()) throw new Error(`${prettyModel(slot.model)} returned an empty answer.`);
    } catch (e) {
      if (!stored.text.trim()) {
        handle.remove();
        this.history = this.history.filter((m) => m !== stored);
      } else if (!signal.aborted) {
        stored.interrupted = true;
        handle.finish(stored);
      }
      saveHistory(this.history);
      throw e;
    }
    stored.ms = performance.now() - this.thinkStarted;
    handle.finish(stored);
    saveHistory(this.history);
    if (digest) {
      beginAnswer();
      await this.speakDigest(signal, question, stored.text);
    } else {
      for (const chunk of speech.end()) this.speaker.speak(chunk);
    }
    await this.speaker.idle();
    if (this.live?.message === stored) this.live = null;
  }

  /** "Digest" delivery: the voice model speaks a faithful spoken version of the frontier answer. */
  private async speakDigest(signal: AbortSignal, question: string, answer: string): Promise<void> {
    const slot = this.settings().voice;
    const speech = new SpeechStream();
    await streamChat(
      {
        provider: slot.provider,
        apiKey: this.keyFor(slot.provider),
        model: slot.model,
        system: DIGEST_PROMPT,
        messages: [{ role: 'user', content: `Question: ${question}\n\nDetailed answer:\n${answer}` }],
        thinking: 'off',
        webSearch: false,
        showThinking: false,
        maxTokens: VOICE_MAX_TOKENS,
        signal,
      },
      { onText: (delta) => speech.push(delta).forEach((c) => this.speaker.speak(c)) },
    );
    for (const chunk of speech.end()) this.speaker.speak(chunk);
  }

  /** Music modes: close the mic while thinking so capture doesn't pause or degrade the music. */
  private releaseMic(): void {
    if (!this.mic.active) return;
    this.mic.stop();
    this.listening = false;
    this.micReleased = true;
    this.update();
  }

  private restoreMic(): void {
    if (!this.micReleased) return;
    this.micReleased = false;
    const s = this.settings();
    if (this.handsFree && s.handsFree.bargeIn) void this.ensureListening();
    // Without a live mic, speak over the user's own music (duck it) instead of stopping it.
    else if (s.thinkingAudio.mode === 'release') setAudioSession('transient');
  }

  // ---- output helpers ---------------------------------------------------------------------------

  private say(text: string, markdown = false): void {
    for (const chunk of markdown ? toSpeechChunks(text) : [text]) this.speaker.speak(chunk);
    void this.speaker.idle().then(() => {
      this.lastSpokeAt = performance.now();
      this.update();
    });
  }

  private chime(name: Earcon): void {
    this.earcons.play(name);
    // Our own sound leaks into the mic; don't mistake it for the user.
    this.strictUntil = performance.now() + 500;
  }

  private reportError(e: unknown): void {
    const message = errorMessage(e);
    this.pushHistory({ id: uid(), role: 'assistant', text: '', at: Date.now(), error: message });
    this.chime('error');
    // Keep it short for the ear: first sentence, no HTTP noise.
    const spoken = message.replace(/\s*\(HTTP \d+\)/g, '').split(/(?<=[.!?])\s/)[0].slice(0, 160);
    this.say(`Sorry, ${spoken}`);
  }

  private onSpeakerChange(): void {
    // iOS can mute a live mic track after speechSynthesis talks; reopen it once we're quiet.
    if (!this.speaker.active && this.handsFree && this.mic.active && !this.mic.healthy)
      void this.mic.restart().catch((e: unknown) => this.micError(e));
    this.update();
  }

  // ---- state --------------------------------------------------------------------------------------

  /** User and error messages are rendered here; assistant answers render while they stream. */
  private pushHistory(m: StoredMessage): void {
    this.history.push(m);
    if (m.role === 'user' || m.error) this.view.addMessage(m);
    if (this.history.length > MAX_STORED_MESSAGES) this.history.splice(0, this.history.length - MAX_STORED_MESSAGES);
    saveHistory(this.history);
  }

  private phase(): Phase {
    if (this.needsTap) return 'paused';
    if (this.mic.hearing) return 'hearing';
    if (this.speaker.active && !this.speaker.paused) return 'speaking';
    if (this.stage) return this.stage;
    if (this.transcribing) return 'transcribing';
    if (this.listening) return 'listening';
    return 'idle';
  }

  private statusText(phase: Phase): string {
    const s = this.settings();
    switch (phase) {
      case 'paused':
        return 'Tap to resume listening';
      case 'hearing':
        return 'Hearing you…';
      case 'speaking':
        return this.handsFree && s.handsFree.bargeIn ? 'Speaking. Talk to interrupt.' : 'Speaking. Tap to stop.';
      case 'thinking':
        return `Thinking · ${this.thinkLabel} · ${fmtDuration(performance.now() - this.thinkStarted)}${this.thinkDetail ? ` · ${this.thinkDetail}` : ''}`;
      case 'responding':
        return 'Responding…';
      case 'transcribing':
        return 'Transcribing…';
      case 'listening': {
        const wake = s.handsFree.wakePhrase.trim();
        const followUp = performance.now() - this.lastSpokeAt < s.handsFree.followUpSec * 1000;
        return this.handsFree && wake && !followUp ? `Listening for “${wake}”…` : 'Listening…';
      }
      case 'idle':
        return this.handsFree ? 'Hands-free is on, but the mic is off' : 'Tap to talk';
    }
  }

  /** Arm the VAD only when an utterance would be acted on (barge-in off = don't listen over ourselves). */
  private syncArming(): void {
    if (!this.listening || !this.mic.active) return;
    const busy = !!this.turn || this.speaker.active;
    if (this.oneShot || !busy || this.settings().handsFree.bargeIn) this.mic.arm();
    else this.mic.disarm();
  }

  update(): void {
    this.syncArming();
    const phase = this.phase();
    this.view.render({ phase, status: this.statusText(phase), handsFree: this.handsFree });
  }
}

function loadHistory(): StoredMessage[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as StoredMessage[]).filter((m) => m && typeof m.text === 'string') : [];
  } catch {
    return [];
  }
}

function saveHistory(history: StoredMessage[]): void {
  // Thinking summaries are bulky and only useful live.
  const slim = history.filter((m) => !m.error).map(({ thinking: _thinking, ...m }) => m);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(slim));
  } catch {
    // Storage full: keep the conversation in memory only.
  }
}
