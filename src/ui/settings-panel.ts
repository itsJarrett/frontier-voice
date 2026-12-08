import { createDeveloperToken, type Playlist } from '../audio/apple-music';
import type { Controller } from '../controller';
import { DEEP_PROMPT, VOICE_PROMPT } from '../prompts';
import { effectiveThinking, listModels } from '../providers';
import {
  GEMINI_VOICES,
  MODEL_DEFAULTS,
  OPENAI_VOICES,
  PROVIDERS,
  PROVIDER_LABEL,
  THINKING_LEVELS,
  adoptAvailableProviders,
  browserSttSupported,
  defaultSettings,
  resolveStt,
  resolveTts,
  saveSettings,
  type ProviderId,
  type Settings,
  type SpeechKind,
} from '../settings';
import { errorMessage, h, prettyModel } from '../util';

type Option = readonly [value: string, label: string];
type Dynamic = string | ((s: Settings) => string);

interface FieldBase {
  path: string;
  label: string;
  hint?: Dynamic;
  show?: (s: Settings) => boolean;
  /** Side effects after the value is written (e.g. provider change resets the model). */
  then?: (s: Settings) => void;
  /** Re-render the whole panel after a change (fields elsewhere depend on this one). */
  rerender?: boolean;
}

type Field =
  | (FieldBase & { kind: 'text' | 'password' | 'textarea'; placeholder?: string; suggestions?: () => readonly string[] })
  | (FieldBase & { kind: 'number'; min: number; max: number; step?: number })
  | (FieldBase & { kind: 'range'; min: number; max: number; step: number; format: (v: number) => string })
  | (FieldBase & { kind: 'checkbox' })
  | (FieldBase & { kind: 'select'; options: () => readonly Option[] });

type Item =
  | Field
  | { kind: 'section'; title: string; hint?: string }
  | { kind: 'custom'; render: () => HTMLElement; show?: (s: Settings) => boolean };

const ENGINE_LABEL: Record<SpeechKind, string> = { browser: 'browser', openai: 'OpenAI', gemini: 'Gemini' };

// Settings paths are compile-time constants below; this is the single untyped access point.
function getPath(s: Settings, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], s);
}

function setPath(s: Settings, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  const parent = keys.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], s) as Record<string, unknown>;
  parent[last] = value;
}

export class SettingsPanel {
  private readonly models = new Map<ProviderId, string[]>();
  private dynamic: (() => void)[] = [];

  constructor(
    private readonly dialog: HTMLDialogElement,
    private readonly settings: () => Settings,
    private readonly controller: Controller,
    private readonly onChange: () => void,
  ) {
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close(); // backdrop
    });
    window.speechSynthesis?.addEventListener('voiceschanged', () => {
      if (dialog.open) this.render();
    });
  }

  open(): void {
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    void this.loadModels(false);
  }

  private commit(rerender = false): void {
    saveSettings(this.settings());
    if (rerender) this.render();
    else for (const f of this.dynamic) f();
    this.onChange();
  }

  private modelsFor(p: ProviderId): readonly string[] {
    return this.models.get(p) ?? [MODEL_DEFAULTS[p].deep, MODEL_DEFAULTS[p].voice];
  }

  private async loadModels(report: boolean): Promise<string[]> {
    const s = this.settings();
    const lines: string[] = [];
    await Promise.all(
      PROVIDERS.filter((p) => s.keys[p].trim()).map(async (p) => {
        try {
          const list = await listModels(p, s.keys[p].trim());
          this.models.set(p, list);
          lines.push(`${PROVIDER_LABEL[p]}: OK, ${list.length} models`);
        } catch (e) {
          lines.push(`${PROVIDER_LABEL[p]}: ${errorMessage(e)}`);
        }
      }),
    );
    if (this.dialog.open) for (const f of this.dynamic) f();
    if (report && !lines.length) lines.push('No keys entered yet.');
    return lines;
  }

  private items(): Item[] {
    const s = this.settings();
    const providerOptions = () => PROVIDERS.map((p) => [p, PROVIDER_LABEL[p]] as const);
    const thinkingOptions = () => THINKING_LEVELS.map((l) => [l, l === 'off' ? 'off (or lowest)' : l] as const);
    const providerChanged = (slot: 'deep' | 'voice') => (st: Settings) => {
      const known = this.modelsFor(st[slot].provider);
      if (!known.includes(st[slot].model)) st[slot].model = MODEL_DEFAULTS[st[slot].provider][slot];
    };
    const keyHint = (p: ProviderId) => (st: Settings) =>
      st.keys[p].trim() ? '' : `Needed for ${PROVIDER_LABEL[p]} models${p === 'anthropic' ? '' : ' and its speech services'}.`;
    const stt = () => resolveStt(s);
    const tts = () => resolveTts(s);
    return [
      { kind: 'section', title: 'API keys', hint: 'Keys stay in this browser and go only to each provider. Use keys with spending limits. Gemini needs a restricted or AI Studio key.' },
      { kind: 'password', path: 'keys.anthropic', label: 'Anthropic API key', placeholder: 'sk-ant-…', hint: keyHint('anthropic'), then: adoptAvailableProviders, rerender: true },
      { kind: 'password', path: 'keys.openai', label: 'OpenAI API key', placeholder: 'sk-…', hint: keyHint('openai'), then: adoptAvailableProviders, rerender: true },
      { kind: 'password', path: 'keys.gemini', label: 'Gemini API key', placeholder: 'AIza…', hint: keyHint('gemini'), then: adoptAvailableProviders, rerender: true },
      { kind: 'checkbox', path: 'rememberKeys', label: 'Remember keys on this device', hint: 'Off: keys are forgotten when the tab closes.' },
      { kind: 'custom', render: () => this.keyCheck() },

      { kind: 'section', title: 'Frontier model', hint: 'The deep thinker. Gets hard, new questions with your chosen thinking level.' },
      { kind: 'select', path: 'deep.provider', label: 'Provider', options: providerOptions, then: providerChanged('deep'), rerender: true },
      { kind: 'text', path: 'deep.model', label: 'Model', suggestions: () => this.modelsFor(s.deep.provider) },
      { kind: 'select', path: 'deep.thinking', label: 'Thinking level', options: thinkingOptions, hint: (st) => `Sends: ${effectiveThinking(st.deep)}` },
      { kind: 'checkbox', path: 'deep.webSearch', label: 'Web search', hint: 'Lets the frontier model search the web (billed by the provider).' },
      { kind: 'number', path: 'maxOutputTokens', label: 'Max output tokens', min: 1024, max: 128000, step: 1024, hint: 'Includes thinking. High and max thinking need room.' },

      { kind: 'section', title: 'Voice model', hint: 'The fast model you talk to. It answers follow-ups from the conversation (including frontier answers) and hands new hard questions to the frontier model.' },
      { kind: 'select', path: 'voice.provider', label: 'Provider', options: providerOptions, then: providerChanged('voice'), rerender: true },
      { kind: 'text', path: 'voice.model', label: 'Model', suggestions: () => this.modelsFor(s.voice.provider) },
      { kind: 'select', path: 'voice.thinking', label: 'Thinking level', options: thinkingOptions, hint: (st) => `Sends: ${effectiveThinking(st.voice)}. Keep low for snappy replies.` },
      { kind: 'checkbox', path: 'voice.webSearch', label: 'Web search' },

      { kind: 'section', title: 'Conversation' },
      {
        kind: 'select',
        path: 'routing',
        label: 'Routing',
        options: () => [
          ['auto', 'Auto: voice model decides when to go deep'],
          ['deep', 'Always ask the frontier model'],
          ['voice', 'Voice model only'],
        ],
        hint: 'Say “go deep …” or “quick question …” to override per question.',
      },
      {
        kind: 'select',
        path: 'delivery',
        label: 'Frontier answers',
        options: () => [
          ['full', 'Read the full answer aloud'],
          ['digest', 'Voice model speaks a faithful digest'],
        ],
      },
      { kind: 'checkbox', path: 'announceDeep', label: 'Announce hand-offs (“Asking Claude Opus 5.5.”)' },
      { kind: 'checkbox', path: 'showThinking', label: 'Show thinking summaries on screen' },
      { kind: 'number', path: 'historyTurns', label: 'Turns of context sent', min: 1, max: 200 },

      { kind: 'section', title: 'Speech input' },
      {
        kind: 'select',
        path: 'stt.engine',
        label: 'Recognizer',
        options: () => [
          ['auto', 'Auto'],
          ['openai', 'OpenAI'],
          ['gemini', 'Gemini'],
          ['browser', browserSttSupported() ? 'Browser (free)' : 'Browser (not supported here)'],
        ],
        hint: () => {
          const k = stt();
          return k ? `Using ${ENGINE_LABEL[k]}.${k === 'browser' ? ' No barge-in; best on desktop Chrome.' : ''}` : 'Nothing available: add an OpenAI or Gemini key.';
        },
        rerender: true,
      },
      { kind: 'text', path: 'stt.openaiModel', label: 'OpenAI model', show: () => stt() === 'openai' },
      { kind: 'text', path: 'stt.geminiModel', label: 'Gemini model', show: () => stt() === 'gemini' },
      { kind: 'text', path: 'stt.language', label: 'Language', placeholder: 'en-US' },
      { kind: 'textarea', path: 'stt.vocabulary', label: 'Vocabulary hints', placeholder: 'Kubernetes, gRPC, Postgres, Tokio, CUDA…', hint: 'Comma-separated terms that recognizers tend to mishear.', show: () => stt() !== 'browser' },

      { kind: 'section', title: 'Speech output' },
      {
        kind: 'select',
        path: 'tts.engine',
        label: 'Voice',
        options: () => [
          ['auto', 'Auto'],
          ['gemini', 'Gemini TTS'],
          ['openai', 'OpenAI Realtime voice'],
          ['browser', 'Browser voice (free)'],
        ],
        hint: () => `Using ${ENGINE_LABEL[tts()]}.`,
        rerender: true,
      },
      { kind: 'select', path: 'tts.geminiVoice', label: 'Gemini voice', options: () => GEMINI_VOICES.map((v) => [v, v] as const), show: () => tts() === 'gemini' },
      { kind: 'text', path: 'tts.geminiModel', label: 'Gemini TTS model', show: () => tts() === 'gemini' },
      { kind: 'select', path: 'tts.openaiVoice', label: 'OpenAI voice', options: () => OPENAI_VOICES.map((v) => [v, v] as const), show: () => tts() === 'openai' },
      { kind: 'text', path: 'tts.openaiModel', label: 'OpenAI Realtime model', show: () => tts() === 'openai' },
      {
        kind: 'select',
        path: 'tts.browserVoice',
        label: 'Browser voice',
        options: () => [['', 'System default'] as const, ...(window.speechSynthesis?.getVoices() ?? []).map((v) => [v.name, `${v.name} (${v.lang})`] as const)],
        show: () => tts() === 'browser',
      },
      { kind: 'range', path: 'tts.rate', label: 'Speed', min: 0.7, max: 1.6, step: 0.05, format: (v) => `${v.toFixed(2)}×` },
      { kind: 'text', path: 'tts.style', label: 'Voice style', hint: 'Delivery instructions for the cloud voices.', show: () => tts() !== 'browser' },
      { kind: 'custom', render: () => h('button', { type: 'button', class: 'btn', text: 'Test voice', onclick: () => this.controller.speakSample() }) },

      { kind: 'section', title: 'Hands-free', hint: 'Turn on with the Hands-free button. Keep the app on screen: phones stop the mic when locked.' },
      { kind: 'range', path: 'handsFree.silenceMs', label: 'End of question after', min: 600, max: 3000, step: 100, format: (v) => `${(v / 1000).toFixed(1)} s of silence` },
      { kind: 'range', path: 'handsFree.sensitivity', label: 'Mic sensitivity', min: 0, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%`, hint: 'Lower it if road noise triggers the mic.' },
      { kind: 'checkbox', path: 'handsFree.bargeIn', label: 'Talk over answers to interrupt' },
      { kind: 'text', path: 'handsFree.wakePhrase', label: 'Wake phrase', placeholder: 'e.g. hey frontier (blank: always listening)', rerender: true },
      { kind: 'number', path: 'handsFree.followUpSec', label: 'Follow-up window (s)', min: 0, max: 300, hint: 'After an answer, talk without the wake phrase for this long.', show: (st) => !!st.handsFree.wakePhrase.trim() },
      { kind: 'checkbox', path: 'handsFree.keepAwake', label: 'Keep the screen awake' },

      { kind: 'section', title: 'While the frontier model thinks' },
      {
        kind: 'select',
        path: 'thinkingAudio.mode',
        label: 'Play',
        options: () => [
          ['silent', 'Silence'],
          ['tone', 'Soft pulse'],
          ['applemusic', 'Apple Music playlist'],
          ['stream', 'Internet radio / stream URL'],
          ['release', 'Nothing: let my own music app play'],
        ],
        hint: (st) =>
          st.thinkingAudio.mode === 'release'
            ? 'Closes the mic while thinking so your music app can play (press play in the app or car). The answer is spoken over it; iOS pauses other audio again when the mic reopens.'
            : st.thinkingAudio.mode === 'applemusic'
              ? 'Plays one of your Apple Music playlists in this app and pauses it when the answer arrives. Needs an Apple Music subscription and a MusicKit developer token.'
              : '',
        rerender: true,
      },
      { kind: 'text', path: 'thinkingAudio.streamUrl', label: 'Stream URL', placeholder: 'https://…/stream.mp3', show: (st) => st.thinkingAudio.mode === 'stream' },
      { kind: 'password', path: 'thinkingAudio.musicToken', label: 'MusicKit developer token', show: (st) => st.thinkingAudio.mode === 'applemusic', rerender: true },
      { kind: 'custom', render: () => this.appleMusic(), show: (st) => st.thinkingAudio.mode === 'applemusic' },

      { kind: 'section', title: 'Prompts' },
      { kind: 'textarea', path: 'prompts.deep', label: 'Frontier model instructions' },
      { kind: 'custom', render: () => this.resetButton('Reset frontier instructions', () => (s.prompts.deep = DEEP_PROMPT)) },
      { kind: 'textarea', path: 'prompts.voice', label: 'Voice model instructions' },
      { kind: 'custom', render: () => this.resetButton('Reset voice instructions', () => (s.prompts.voice = VOICE_PROMPT)) },

      { kind: 'section', title: 'Data' },
      {
        kind: 'custom',
        render: () =>
          h(
            'div',
            { class: 'row-buttons' },
            h('button', { type: 'button', class: 'btn', text: 'Clear conversation', onclick: () => this.controller.clearConversation() }),
            h('button', {
              type: 'button',
              class: 'btn danger',
              text: 'Reset settings (keeps keys)',
              onclick: () => {
                if (!confirm('Reset all settings except API keys?')) return;
                const st = this.settings();
                Object.assign(st, defaultSettings(), { keys: st.keys, rememberKeys: st.rememberKeys });
                this.commit(true);
              },
            }),
          ),
      },
    ];
  }

  private render(): void {
    const s = this.settings();
    this.dynamic = [];
    const body = h('div', { class: 'sheet-body' });
    for (const item of this.items()) {
      if (item.kind === 'section') {
        body.append(h('h3', { text: item.title }));
        if (item.hint) body.append(h('p', { class: 'section-hint', text: item.hint }));
        continue;
      }
      const el = item.kind === 'custom' ? item.render() : this.field(item);
      body.append(el);
      if (item.show) {
        const show = item.show;
        const sync = () => (el.hidden = !show(s));
        sync();
        this.dynamic.push(sync);
      }
    }
    const header = h(
      'header',
      { class: 'sheet-header' },
      h('h2', { text: 'Settings' }),
      h('button', { type: 'button', class: 'btn primary', text: 'Done', onclick: () => this.dialog.close() }),
    );
    this.dialog.replaceChildren(header, body);
  }

  private field(f: Field): HTMLElement {
    const s = this.settings();
    const id = `f-${f.path.replace(/\./g, '-')}`;
    const value = getPath(s, f.path);
    const hint = h('small', { class: 'hint' });
    const syncHint = () => {
      const text = typeof f.hint === 'function' ? f.hint(s) : (f.hint ?? '');
      hint.textContent = text;
      hint.hidden = !text;
    };
    let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    let extra: HTMLElement | null = null;
    switch (f.kind) {
      case 'checkbox': {
        const box = h('input', { type: 'checkbox', id });
        box.checked = value === true;
        input = box;
        break;
      }
      case 'select': {
        const sel = h('select', { id });
        for (const [v, label] of f.options()) sel.append(h('option', { value: v, text: label }));
        sel.value = String(value);
        input = sel;
        break;
      }
      case 'textarea': {
        const ta = h('textarea', { id, rows: f.path.startsWith('prompts.') ? 8 : 3, placeholder: f.placeholder ?? '' });
        ta.value = String(value ?? '');
        input = ta;
        break;
      }
      case 'range': {
        const r = h('input', { type: 'range', id, min: String(f.min), max: String(f.max), step: String(f.step) });
        r.value = String(value);
        const out = h('output', { for: id, text: f.format(Number(value)) });
        r.addEventListener('input', () => (out.textContent = f.format(Number(r.value))));
        extra = out;
        input = r;
        break;
      }
      case 'number': {
        const n = h('input', { type: 'number', id, min: String(f.min), max: String(f.max), step: String(f.step ?? 1), inputmode: 'numeric' });
        n.value = String(value);
        input = n;
        break;
      }
      default: {
        const t = h('input', {
          type: f.kind === 'password' ? 'password' : 'text',
          id,
          placeholder: f.placeholder ?? '',
          autocomplete: 'off',
          autocapitalize: 'off',
          spellcheck: 'false',
        });
        t.value = String(value ?? '');
        if (f.kind === 'text' && f.suggestions) {
          const listId = `${id}-list`;
          const suggestions = f.suggestions;
          const list = h('datalist', { id: listId });
          const fill = () => list.replaceChildren(...suggestions().map((m) => h('option', { value: m, label: prettyModel(m) })));
          fill();
          this.dynamic.push(fill);
          t.setAttribute('list', listId);
          extra = list;
        }
        input = t;
      }
    }
    const read = (): unknown => {
      if (input instanceof HTMLInputElement && input.type === 'checkbox') return input.checked;
      if (f.kind === 'number' || f.kind === 'range') {
        const n = Number(input.value);
        return Number.isFinite(n) ? Math.min(f.max, Math.max(f.min, n)) : getPath(s, f.path);
      }
      return f.kind === 'password' ? input.value.trim() : input.value;
    };
    // Keys commit on blur ("change") because committing them re-renders the panel.
    const event = f.kind === 'checkbox' || f.kind === 'select' || f.rerender ? 'change' : 'input';
    input.addEventListener(event, () => {
      setPath(s, f.path, read());
      f.then?.(s);
      this.commit(f.rerender);
    });
    syncHint();
    this.dynamic.push(syncHint);
    const label = h('label', { for: id, text: f.label });
    if (f.kind === 'checkbox') return h('div', { class: 'field check' }, input, label, hint);
    return h('div', { class: 'field' }, label, input, extra, hint);
  }

  private keyCheck(): HTMLElement {
    const out = h('div', { class: 'hint' });
    const btn = h('button', {
      type: 'button',
      class: 'btn',
      text: 'Check keys',
      onclick: async () => {
        btn.disabled = true;
        out.textContent = 'Checking…';
        out.textContent = (await this.loadModels(true)).join('\n');
        btn.disabled = false;
      },
    });
    return h('div', { class: 'field' }, btn, out);
  }

  private resetButton(label: string, reset: () => void): HTMLElement {
    return h('button', {
      type: 'button',
      class: 'btn subtle',
      text: label,
      onclick: () => {
        reset();
        this.commit(true);
      },
    });
  }

  private appleMusic(): HTMLElement {
    const s = this.settings();
    const music = this.controller.music;
    const status = h('div', { class: 'hint' });
    const report = (text: string) => (status.textContent = text);
    const run = (fn: () => Promise<void>) => () => void fn().catch((e: unknown) => report(errorMessage(e)));

    const team = h('input', { type: 'text', placeholder: 'Team ID (10 characters)', autocapitalize: 'characters' });
    const keyId = h('input', { type: 'text', placeholder: 'Key ID (10 characters)', autocapitalize: 'characters' });
    const p8 = h('textarea', { rows: 4, placeholder: '-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----' });
    const create = h('button', {
      type: 'button',
      class: 'btn',
      text: 'Create token',
      onclick: run(async () => {
        s.thinkingAudio.musicToken = await createDeveloperToken(team.value, keyId.value, p8.value, location.origin);
        p8.value = '';
        this.commit(true);
      }),
    });
    const generator = h(
      'details',
      { class: 'generator' },
      h('summary', { text: 'Create a token from your MusicKit key (.p8)' }),
      h('p', {
        class: 'hint',
        text: 'Apple Developer account › Keys › create a key with MusicKit enabled. The token is signed here, pinned to this site, valid about six months. The key itself is not stored.',
      }),
      team,
      keyId,
      p8,
      create,
    );

    const playlist = h('select', {}, h('option', { value: s.thinkingAudio.playlistId, text: s.thinkingAudio.playlistName || 'No playlist chosen' }));
    playlist.value = s.thinkingAudio.playlistId;
    playlist.addEventListener('change', () => {
      s.thinkingAudio.playlistId = playlist.value;
      s.thinkingAudio.playlistName = playlist.selectedOptions[0]?.textContent ?? '';
      this.commit();
    });
    const fill = (lists: Playlist[]) => {
      playlist.replaceChildren(h('option', { value: '', text: 'Choose a playlist' }), ...lists.map((p) => h('option', { value: p.id, text: p.name })));
      playlist.value = s.thinkingAudio.playlistId;
    };
    const token = s.thinkingAudio.musicToken;
    const buttons = h(
      'div',
      { class: 'row-buttons' },
      h('button', {
        type: 'button',
        class: 'btn',
        text: music.authorized ? 'Apple Music connected' : 'Connect Apple Music',
        disabled: !token,
        onclick: run(async () => {
          report((await music.authorize(token)) ? 'Connected.' : 'Not connected.');
          const lists = await music.playlists(token);
          fill(lists);
          report(`Connected. ${lists.length} playlists.`);
        }),
      }),
      h('button', {
        type: 'button',
        class: 'btn',
        text: 'Test 5 s',
        disabled: !token,
        onclick: run(async () => {
          await music.play(token, s.thinkingAudio.playlistId);
          report('Playing…');
          setTimeout(() => {
            music.pause();
            report('Works.');
          }, 5000);
        }),
      }),
    );
    return h('div', { class: 'field apple-music' }, generator, h('label', { text: 'Playlist' }), playlist, buttons, status);
  }
}
