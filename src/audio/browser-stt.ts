import { abortError } from '../util';

/**
 * One-shot Web Speech recognition (browser endpointing). A fresh recognizer per utterance and no
 * stop()/abort() on the happy path: both are needed for Safari's recognizer to keep hearing.
 */
export function recognizeOnce(opts: { lang: string; onInterim(text: string): void; signal: AbortSignal }): Promise<string> {
  const Ctor = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Ctor) return Promise.reject(new Error('Speech recognition is not available in this browser.'));
  if (opts.signal.aborted) return Promise.reject(abortError());
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const rec = new Ctor();
  rec.lang = opts.lang || navigator.language;
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  let final = '';
  let interim = '';
  let failure: Error | null = null;
  rec.onresult = (e) => {
    interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) final += r[0].transcript;
      else interim += r[0].transcript;
    }
    opts.onInterim((final + interim).trim());
  };
  rec.onerror = (e) => {
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    failure = new Error(
      e.error === 'not-allowed' || e.error === 'service-not-allowed'
        ? 'Microphone or speech recognition permission was denied.'
        : `Speech recognition error: ${e.error}`,
    );
  };
  rec.onend = () => {
    opts.signal.removeEventListener('abort', onAbort);
    if (opts.signal.aborted) reject(abortError());
    else if (failure) reject(failure);
    else resolve((final || interim).trim());
  };
  const onAbort = () => rec.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  rec.start();
  return promise;
}
