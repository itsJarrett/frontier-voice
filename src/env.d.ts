/// <reference types="vite/client" />

// Web Speech recognition is not in lib.dom; Safari only ships the webkit-prefixed constructor.
interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: { readonly transcript: string };
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [index: number]: SpeechRecognitionResultLike };
}

interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: Event & { readonly error: string }) => void) | null;
  onend: (() => void) | null;
  onspeechstart: (() => void) | null;
}

/** The slice of MusicKit JS v3 this app uses. */
interface MusicKitInstance {
  readonly isAuthorized: boolean;
  readonly isPlaying: boolean;
  volume: number;
  authorize(): Promise<string | void>;
  setQueue(options: Record<string, unknown>): Promise<unknown>;
  play(): Promise<void> | void;
  pause(): void;
  api: { music(path: string, params?: Record<string, unknown>): Promise<{ data: unknown }> };
}

interface MusicKitGlobal {
  configure(options: { developerToken: string; app: { name: string; build: string } }): Promise<MusicKitInstance>;
  getInstance(): MusicKitInstance;
}

interface Window {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  /** Loaded on demand from Apple's CDN. */
  MusicKit?: MusicKitGlobal;
}
