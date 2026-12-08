function wavHeader(dataBytes: number, rate: number): ArrayBuffer {
  const b = new ArrayBuffer(44);
  const v = new DataView(b);
  const tag = (offset: number, s: string) => {
    for (let i = 0; i < 4; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  tag(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  tag(36, 'data');
  v.setUint32(40, dataBytes, true);
  return b;
}

/** Wrap raw 16-bit little-endian mono PCM in a WAV container. */
export function pcm16ToWav(pcm: Uint8Array<ArrayBuffer>, rate: number): Blob {
  return new Blob([wavHeader(pcm.byteLength, rate), pcm], { type: 'audio/wav' });
}

/** Encode float samples in [-1, 1] as a 16-bit mono WAV. */
export function floatToWav(samples: Float32Array, rate: number): Blob {
  const pcm = new DataView(new ArrayBuffer(samples.length * 2));
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([wavHeader(pcm.byteLength, rate), pcm.buffer], { type: 'audio/wav' });
}

/** Box-filter decimation; plenty for speech going to a recognizer. */
export function downsample(input: Float32Array, from: number, to: number): Float32Array {
  if (to >= from) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

/** Synthesize a short sequence of soft sine tones (earcons) as WAV. */
export function toneWav(notes: { hz: number; ms: number; gain?: number }[], rate = 24000): Blob {
  const total = notes.reduce((n, t) => n + Math.round((t.ms / 1000) * rate), 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const t of notes) {
    const len = Math.round((t.ms / 1000) * rate);
    const attack = Math.min(len / 4, rate * 0.006);
    const release = len * 0.45;
    for (let i = 0; i < len; i++) {
      const env = Math.min(1, i / attack, (len - i) / release);
      out[offset + i] = t.hz ? Math.sin((2 * Math.PI * t.hz * i) / rate) * env * (t.gain ?? 0.25) : 0;
    }
    offset += len;
  }
  return floatToWav(out, rate);
}

let silence: string | null = null;

/** A 100 ms silent clip used to unlock media elements inside a user gesture. */
export function silentWavUrl(): string {
  silence ??= URL.createObjectURL(floatToWav(new Float32Array(2400), 24000));
  return silence;
}
