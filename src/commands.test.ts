import { describe, expect, it } from 'vitest';
import { matchCommand, routePrefix, stripWake } from './commands';

describe('voice commands', () => {
  it('matches short commands through fillers and punctuation', () => {
    expect(matchCommand('Stop.')).toBe('stop');
    expect(matchCommand('okay, never mind')).toBe('stop');
    expect(matchCommand('Say that again, please.')).toBe('repeat');
    expect(matchCommand('Hey, go deeper!')).toBe('deeper');
    expect(matchCommand('Start over')).toBe('reset');
  });

  it('never treats a real question as a command', () => {
    expect(matchCommand('wait, what was the second option you mentioned for retries')).toBeNull();
    expect(matchCommand('how do I stop a goroutine')).toBeNull();
  });

  it('routes by spoken prefix', () => {
    expect(routePrefix('Go deep on how Raft handles split votes')).toEqual({ route: 'deep', text: 'how Raft handles split votes' });
    expect(routePrefix('Ask Claude: why is my borrow checker angry?')).toEqual({ route: 'deep', text: 'why is my borrow checker angry?' });
    expect(routePrefix('Quick question, what port does Postgres use?')).toEqual({ route: 'voice', text: 'what port does Postgres use?' });
    expect(routePrefix('quickly')).toBeNull();
    expect(routePrefix('What is a deep copy?')).toBeNull();
  });

  it('strips the wake phrase regardless of transcription punctuation', () => {
    expect(stripWake('Hey, Frontier. What is MVCC?', 'hey frontier')).toBe('What is MVCC?');
    expect(stripWake('Hey frontier', 'Hey Frontier')).toBe('');
    expect(stripWake('What is MVCC?', 'hey frontier')).toBeNull();
    expect(stripWake('anything', '')).toBe('anything');
  });
});
