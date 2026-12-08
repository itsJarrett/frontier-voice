export type CommandKind = 'stop' | 'repeat' | 'reset' | 'sleep' | 'faster' | 'slower' | 'deeper';

const PHRASES: Record<CommandKind, readonly string[]> = {
  stop: ['stop', 'cancel', 'never mind', 'nevermind', 'quiet', 'be quiet', 'shut up', 'enough', 'thats enough', 'stop talking', 'hold on', 'wait', 'pause'],
  repeat: ['repeat', 'repeat that', 'say that again', 'say again', 'come again', 'one more time', 'what did you say'],
  reset: ['new conversation', 'start over', 'reset', 'new chat', 'clear conversation', 'start a new conversation', 'fresh start'],
  sleep: ['stop listening', 'go to sleep', 'pause listening', 'goodbye', 'sleep', 'hands free off'],
  faster: ['faster', 'speak faster', 'talk faster', 'speed up'],
  slower: ['slower', 'speak slower', 'talk slower', 'slow down'],
  deeper: ['go deeper', 'go deep', 'think harder', 'dig deeper', 'more detail', 'deep dive', 'ask the big model', 'ask the frontier model', 'escalate'],
};

const LEADING_FILLER = /^(?:ok(?:ay)?|hey|please|um+|uh+|so|alright|all right)\s+/;
const TRAILING_FILLER = /\s+(?:please|thanks|thank you)$/;

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2019']/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Short utterances that control the app instead of going to a model. */
export function matchCommand(text: string): CommandKind | null {
  let n = normalize(text);
  if (!n || n.split(' ').length > 6) return null;
  for (let i = 0; i < 3; i++) n = n.replace(LEADING_FILLER, '').replace(TRAILING_FILLER, '');
  for (const kind of Object.keys(PHRASES) as CommandKind[]) if (PHRASES[kind].includes(n)) return kind;
  return null;
}

/** "Go deep: ..." forces the frontier model; "Quick question: ..." keeps it on the voice model. */
export function routePrefix(text: string): { route: 'deep' | 'voice'; text: string } | null {
  const deep =
    /^\s*(?:(?:ok(?:ay)?|hey)[,\s]+)?(?:go deep(?:er)?|deep dive|deep mode|think hard(?:er)?|ask (?:the )?(?:big|frontier|smart|deep) model|ask (?:claude|chatgpt|gpt|gemini|opus|fable))\b[\s,:.-]*(?:(?:on|about|into)\s+)?/i.exec(
      text,
    );
  if (deep) return { route: 'deep', text: text.slice(deep[0].length).trim() };
  const quick = /^\s*(?:quick(?:ly)?(?: question)?|briefly|real quick)\b[\s,:.-]*/i.exec(text);
  const rest = quick ? text.slice(quick[0].length).trim() : '';
  return rest ? { route: 'voice', text: rest } : null;
}

/** Returns the text after the wake phrase, or null when the utterance doesn't start with it. */
export function stripWake(text: string, wake: string): string | null {
  const target = normalize(wake);
  if (!target) return text;
  const words = text.trim().split(/\s+/);
  const n = target.split(' ').length;
  if (normalize(words.slice(0, n).join(' ')) !== target) return null;
  return words
    .slice(n)
    .join(' ')
    .replace(/^[\s,.:;!?-]+/, '');
}
