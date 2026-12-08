import { bytesToBase64 } from '../util';

const SCRIPT_URL = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';
/** Apple's maximum developer-token lifetime (about six months). */
const MAX_TOKEN_SECONDS = 15_777_000;

export interface Playlist {
  id: string;
  name: string;
}

let script: Promise<MusicKitGlobal> | null = null;

function loadMusicKit(): Promise<MusicKitGlobal> {
  if (window.MusicKit) return Promise.resolve(window.MusicKit);
  if (script) return script;
  const { promise, resolve, reject } = Promise.withResolvers<MusicKitGlobal>();
  // Register before injecting: `musickitloaded` does not replay for late listeners.
  document.addEventListener(
    'musickitloaded',
    () => (window.MusicKit ? resolve(window.MusicKit) : reject(new Error('MusicKit failed to initialize.'))),
    { once: true },
  );
  const el = document.createElement('script');
  el.src = SCRIPT_URL;
  el.async = true;
  el.onerror = () => {
    script = null;
    reject(new Error("Couldn't load MusicKit JS from Apple."));
  };
  document.head.append(el);
  script = promise;
  return promise;
}

/** Plays the listener's own Apple Music playlist in-page while the frontier model thinks. */
export class AppleMusic {
  private instance: MusicKitInstance | null = null;
  private loading: Promise<MusicKitInstance> | null = null;
  private token = '';
  private queued = '';

  get authorized(): boolean {
    return !!this.instance?.isAuthorized;
  }

  async load(token: string): Promise<MusicKitInstance> {
    if (!token) throw new Error('Add an Apple Music developer token first.');
    if (token === this.token && this.instance) return this.instance;
    if (token === this.token && this.loading) return this.loading;
    this.token = token;
    this.instance = null;
    this.queued = '';
    this.loading = loadMusicKit().then((kit) => kit.configure({ developerToken: token, app: { name: 'Frontier Voice', build: '1.0.0' } }));
    try {
      this.instance = await this.loading;
      return this.instance;
    } catch (e) {
      this.token = '';
      throw new Error(`Apple Music rejected the developer token: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.loading = null;
    }
  }

  /** Opens Apple's sign-in window; call from a click. */
  async authorize(token: string): Promise<boolean> {
    const music = await this.load(token);
    await music.authorize();
    return music.isAuthorized;
  }

  async playlists(token: string): Promise<Playlist[]> {
    const music = await this.load(token);
    const out: Playlist[] = [];
    let path: string | undefined = '/v1/me/library/playlists';
    let params: Record<string, unknown> = { limit: 100 };
    for (let page = 0; path && page < 20; page++) {
      const res = await music.api.music(path, params);
      const body = res.data as { next?: string; data?: { id: string; attributes?: { name?: string } }[] };
      for (const p of body.data ?? []) out.push({ id: p.id, name: p.attributes?.name ?? p.id });
      path = body.next;
      params = {};
    }
    return out;
  }

  async play(token: string, playlistId: string): Promise<void> {
    if (!playlistId) throw new Error('Pick an Apple Music playlist in Settings › While thinking.');
    const music = await this.load(token);
    if (!music.isAuthorized) throw new Error('Connect Apple Music in Settings › While thinking.');
    if (this.queued !== playlistId) {
      await music.setQueue({ playlist: playlistId });
      this.queued = playlistId;
    }
    await music.play();
  }

  pause(): void {
    if (this.instance?.isPlaying) this.instance.pause();
  }
}

function base64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Sign a MusicKit developer token (ES256 JWT) in the browser from an Apple .p8 key. WebCrypto's
 * ECDSA output is raw r||s, exactly what JWS expects. Only the token is stored, never the key.
 */
export async function createDeveloperToken(teamId: string, keyId: string, p8: string, origin: string): Promise<string> {
  const der = Uint8Array.from(atob(p8.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const json = (o: object) => base64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${json({ alg: 'ES256', kid: keyId.trim() })}.${json({
    iss: teamId.trim(),
    iat: now,
    exp: now + MAX_TOKEN_SECONDS - 60,
    origin: [origin],
  })}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return `${input}.${base64url(new Uint8Array(signature))}`;
}
