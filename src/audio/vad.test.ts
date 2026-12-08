import { describe, expect, it } from 'vitest';
import { Vad, type VadConfig, type VadEvent } from './vad';

const FRAME_MS = 1024 / 48;
const cfg: VadConfig = { silenceMs: 1400, sensitivity: 0.5, strict: false };

/** Run a dB timeline (segments of [dB, milliseconds]) and collect events with their times. */
function run(vad: Vad, timeline: [number, number][], c = cfg): { event: VadEvent; at: number }[] {
  const out: { event: VadEvent; at: number }[] = [];
  let t = 0;
  for (const [db, ms] of timeline) {
    for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS, t += FRAME_MS) {
      // speech is bursty: syllables with short dips, not a flat tone
      const level = db > -45 && Math.floor(t / 90) % 4 === 3 ? db - 14 : db;
      const e = vad.step(level, c);
      if (e) out.push({ event: e, at: Math.round(t) });
    }
  }
  return out;
}

describe('Vad', () => {
  it('detects an utterance over quiet background and ends it after the configured silence', () => {
    const events = run(new Vad(FRAME_MS), [
      [-62, 1500],
      [-30, 2000],
      [-62, 2500],
    ]);
    expect(events.map((e) => e.event)).toEqual(['start', 'end']);
    expect(events[0].at).toBeGreaterThanOrEqual(1500);
    expect(events[0].at).toBeLessThan(1800);
    expect(events[1].at - 3500).toBeGreaterThanOrEqual(1400 - FRAME_MS);
    expect(events[1].at - 3500).toBeLessThan(1700);
  });

  it('adapts to a sustained rise in road noise instead of hearing it as endless speech', () => {
    const vad = new Vad(FRAME_MS);
    const events = run(vad, [
      [-62, 2000],
      [-46, 8000], // engine/road noise steps up and stays
    ]);
    // At most one spurious detection, and it must end once the floor has caught up.
    expect(events.length).toBeLessThanOrEqual(2);
    if (events.length) expect(events.at(-1)?.event).not.toBe('start');
    expect(vad.floor).toBeGreaterThan(-50);
    // Speech above the new noise level is still heard.
    const after = run(vad, [
      [-22, 1500],
      [-46, 2000],
    ]);
    expect(after.map((e) => e.event)).toEqual(['start', 'end']);
  });

  it('ignores short clicks and needs a longer onset in strict (barge-in) mode', () => {
    const vad = new Vad(FRAME_MS);
    expect(run(vad, [
      [-62, 1500],
      [-25, 60],
      [-62, 1500],
    ])).toEqual([]);
    const strict = { ...cfg, strict: true };
    expect(run(vad, [
      [-36, 200],
      [-62, 1500],
    ], strict)).toEqual([]);
  });
});
