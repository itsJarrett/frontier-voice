import './styles.css';
import { Controller } from './controller';
import { effectiveThinking } from './providers';
import { PROVIDERS, THINKING_LABEL, THINKING_LEVELS, loadSettings, saveSettings, type Route } from './settings';
import { SettingsPanel } from './ui/settings-panel';
import { DomView } from './ui/view';
import { $, h, prettyModel } from './util';

const settings = loadSettings();

const view = new DomView(
  {
    log: $('#log'),
    orb: $('#orb'),
    orbLabel: $('#orb-label'),
    status: $('#status'),
    interim: $('#interim'),
    toast: $('#toast'),
    handsFree: $('#btn-hands'),
  },
  (markdown) => controller.replay(markdown),
);
const controller = new Controller(() => settings, view);
const panel = new SettingsPanel($<HTMLDialogElement>('#settings'), () => settings, controller, refresh);

for (const m of controller.history) {
  const handle = view.addMessage(m);
  if (m.role === 'assistant') handle.finish(m);
}

const thinkSeg = $('#think-seg');
for (const level of THINKING_LEVELS) {
  thinkSeg.append(
    h('button', {
      type: 'button',
      'data-value': level,
      text: THINKING_LABEL[level],
      onclick: () => {
        settings.deep.thinking = level;
        saveSettings(settings);
        refresh();
      },
    }),
  );
}

const ROUTES: [Route, string][] = [
  ['auto', 'Auto'],
  ['deep', 'Frontier'],
  ['voice', 'Voice'],
];
const routeSeg = $('#route-seg');
for (const [route, label] of ROUTES) {
  routeSeg.append(
    h('button', {
      type: 'button',
      'data-value': route,
      text: label,
      onclick: () => {
        settings.routing = route;
        saveSettings(settings);
        refresh();
      },
    }),
  );
}

const webButton = $('#btn-web');
webButton.addEventListener('click', () => {
  settings.deep.webSearch = !settings.deep.webSearch;
  saveSettings(settings);
  refresh();
});

$('#btn-hands').addEventListener('click', () => void controller.setHandsFree(!controller.handsFree));
$('#orb').addEventListener('click', () => void controller.tap());
$('#btn-settings').addEventListener('click', () => panel.open());
$('#models-line').addEventListener('click', () => panel.open());
$('#btn-new').addEventListener('click', () => {
  controller.clearConversation();
  view.toast('New conversation');
});

const input = $<HTMLInputElement>('#text-in');
$<HTMLFormElement>('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  input.blur();
  controller.submitText(text);
});

function refresh(): void {
  for (const b of thinkSeg.querySelectorAll<HTMLElement>('button')) b.classList.toggle('on', b.dataset.value === settings.deep.thinking);
  for (const b of routeSeg.querySelectorAll<HTMLElement>('button')) b.classList.toggle('on', b.dataset.value === settings.routing);
  webButton.classList.toggle('on', settings.deep.webSearch);
  webButton.setAttribute('aria-pressed', String(settings.deep.webSearch));
  const deep = `${prettyModel(settings.deep.model)} · ${effectiveThinking(settings.deep)}${settings.deep.webSearch ? ' · web' : ''}`;
  $('#models-line').replaceChildren(h('span', { text: `Frontier: ${deep}` }), h('span', { text: `Voice: ${prettyModel(settings.voice.model)}` }));
  controller.update();
}

refresh();
if (!PROVIDERS.some((p) => settings.keys[p].trim())) {
  panel.open();
  view.toast('Add at least one API key to start.');
}
