import { defineConfig, type Plugin } from 'vite';

// Production-only CSP: the app talks to provider APIs directly from the browser, so
// connect-src must allow https/wss; scripts stay locked to our bundle (+ MusicKit JS).
const CSP = [
  "default-src 'self'",
  "script-src 'self' blob: https://js-cdn.music.apple.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "connect-src 'self' https: wss://api.openai.com",
  "frame-src 'self' https:",
  "worker-src 'self' blob:",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

function csp(): Plugin {
  return {
    name: 'inject-csp',
    apply: 'build',
    transformIndexHtml: (html) =>
      html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
  };
}

export default defineConfig({
  base: './',
  plugins: [csp()],
  build: { target: 'es2022' },
});
