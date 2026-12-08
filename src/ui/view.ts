import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { MessageHandle, Phase, StoredMessage, View, ViewState } from '../controller';
import type { Source } from '../providers/types';
import { fmtDuration, h, prettyModel } from '../util';

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }));
}

const ORB_LABEL: Record<Phase, string> = {
  idle: 'Tap to talk',
  paused: 'Tap to resume',
  listening: 'Listening',
  hearing: 'Hearing you',
  transcribing: 'Transcribing',
  responding: 'Responding',
  thinking: 'Thinking',
  speaking: 'Tap to stop',
};

function metaText(m: StoredMessage): string {
  const parts = [m.model ? prettyModel(m.model) : '', m.effort ? `thinking ${m.effort}` : '', m.web ? 'web' : ''];
  if (m.ms) parts.push(fmtDuration(m.ms));
  if (m.interrupted) parts.push('interrupted');
  return parts.filter(Boolean).join(' · ');
}

export interface ViewElements {
  log: HTMLElement;
  orb: HTMLElement;
  orbLabel: HTMLElement;
  status: HTMLElement;
  interim: HTMLElement;
  toast: HTMLElement;
  handsFree: HTMLElement;
}

export class DomView implements View {
  private levelFrame = 0;
  private level01 = 0;
  private toastTimer = 0;

  constructor(
    private readonly els: ViewElements,
    private readonly onReplay: (markdown: string) => void,
  ) {}

  render({ phase, status, handsFree }: ViewState): void {
    this.els.orb.dataset.phase = phase;
    this.els.orbLabel.textContent = ORB_LABEL[phase];
    // The orb already says it; keep the line for details (timer, search, wake phrase).
    this.els.status.textContent = status === ORB_LABEL[phase] ? '' : status;
    this.els.handsFree.classList.toggle('on', handsFree);
    this.els.handsFree.setAttribute('aria-pressed', String(handsFree));
  }

  level(db: number, threshold: number): void {
    // 0 a little below the speech threshold, 1 well above it.
    this.level01 = Math.min(1, Math.max(0, (db - threshold + 12) / 30));
    if (this.levelFrame) return;
    this.levelFrame = requestAnimationFrame(() => {
      this.levelFrame = 0;
      this.els.orb.style.setProperty('--level', this.level01.toFixed(3));
    });
  }

  interim(text: string): void {
    this.els.interim.textContent = text;
    this.els.interim.hidden = !text;
  }

  clearMessages(): void {
    this.els.log.replaceChildren();
  }

  toast(text: string, kind: 'info' | 'error' = 'info'): void {
    const t = this.els.toast;
    t.textContent = text;
    t.dataset.kind = kind;
    t.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => (t.hidden = true), kind === 'error' ? 7000 : 3500);
  }

  private nearBottom(): boolean {
    const log = this.els.log;
    return log.scrollHeight - log.scrollTop - log.clientHeight < 140;
  }

  private append(el: HTMLElement): void {
    const stick = this.nearBottom();
    this.els.log.append(el);
    if (stick) this.els.log.scrollTop = this.els.log.scrollHeight;
  }

  addMessage(m: StoredMessage): MessageHandle {
    if (m.error || m.role === 'user') {
      const el = h('article', { class: m.error ? 'msg error' : 'msg user' }, h('div', { class: 'body', text: m.error ?? m.text }));
      this.append(el);
      return {
        appendText: () => {},
        appendThinking: () => {},
        setStatus: () => {},
        addSource: () => {},
        setSearchWidget: () => {},
        finish: () => {},
        remove: () => el.remove(),
      };
    }

    let text = m.text;
    let thinkingRaw = m.thinking ?? '';
    let frame = 0;
    const meta = h('span', { class: 'meta', text: metaText(m) });
    const header = h('header', {}, h('span', { class: `badge ${m.tier ?? ''}`, text: m.tier === 'deep' ? 'Frontier' : 'Voice' }), meta);
    const thinkingText = h('div', { class: 'thinking-text' });
    const thinking = h('details', { class: 'thinking' }, h('summary', { text: 'Thinking' }), thinkingText);
    thinking.hidden = !thinkingRaw;
    const status = h('div', { class: 'status-line' });
    status.hidden = true;
    const body = h('div', { class: 'body markdown' });
    const sourceList = h('ol', { class: 'source-list' });
    const sourcesSummary = h('summary', { text: 'Sources' });
    const sources = h('details', { class: 'sources' }, sourcesSummary, sourceList);
    sources.hidden = true;
    const widget = h('div', { class: 'search-widget' });
    widget.hidden = true;
    const footer = h(
      'footer',
      {},
      h('button', { class: 'mini', type: 'button', text: 'Replay', onclick: () => this.onReplay(text) }),
      h('button', { class: 'mini', type: 'button', text: 'Copy', onclick: () => void navigator.clipboard?.writeText(text) }),
    );
    footer.hidden = true;
    const el = h('article', { class: `msg assistant ${m.tier ?? ''}` }, header, thinking, status, body, sources, widget, footer);
    const seen = new Set<string>();
    const addSource = (src: Source) => {
      if (seen.has(src.url)) return;
      seen.add(src.url);
      let label = src.title || src.url;
      try {
        label = src.title || new URL(src.url).hostname;
      } catch {
        // keep the raw URL as the label
      }
      sourceList.append(h('li', {}, h('a', { href: src.url, target: '_blank', rel: 'noopener noreferrer', text: label })));
      sourcesSummary.textContent = `Sources (${seen.size})`;
      sources.hidden = false;
    };
    const paint = () => {
      frame = 0;
      const stick = this.nearBottom();
      body.innerHTML = renderMarkdown(text);
      thinkingText.textContent = thinkingRaw;
      if (stick) this.els.log.scrollTop = this.els.log.scrollHeight;
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(paint);
    };
    for (const src of m.sources ?? []) addSource(src);
    this.append(el);
    if (text) paint();

    return {
      appendText: (delta) => {
        text += delta;
        schedule();
      },
      appendThinking: (delta) => {
        thinkingRaw += delta;
        thinking.hidden = false;
        schedule();
      },
      setStatus: (s) => {
        status.textContent = s;
        status.hidden = !s;
      },
      addSource,
      setSearchWidget: (html) => {
        // Gemini's terms require showing Google Search suggestions; sandboxed, no scripts.
        const iframe = h('iframe', { title: 'Google Search suggestions', sandbox: 'allow-popups allow-popups-to-escape-sandbox' });
        iframe.srcdoc = html;
        widget.replaceChildren(iframe);
        widget.hidden = false;
      },
      finish: (final) => {
        cancelAnimationFrame(frame);
        text = final.text;
        thinkingRaw = final.thinking ?? thinkingRaw;
        meta.textContent = metaText(final);
        status.hidden = true;
        footer.hidden = false;
        el.classList.toggle('interrupted', !!final.interrupted);
        paint();
      },
      remove: () => {
        cancelAnimationFrame(frame);
        el.remove();
      },
    };
  }
}
