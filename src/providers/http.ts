import { PROVIDER_LABEL, type ProviderId } from '../settings';
import { isAbort } from '../util';
import { ProviderError } from './types';

async function errorFrom(res: Response, provider: ProviderId): Promise<ProviderError> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      detail = j?.error?.message ?? j?.message ?? text;
    } catch {
      detail = text;
    }
  } catch {
    // body unreadable; fall back to the status line
  }
  const label = PROVIDER_LABEL[provider];
  const msg = detail.trim().slice(0, 400) || res.statusText || 'request failed';
  return new ProviderError(`${label}: ${msg} (HTTP ${res.status})`, res.status);
}

/**
 * fetch() that turns HTTP errors into ProviderError and explains opaque network failures.
 * OpenAI omits CORS headers on error responses, so a bad key there surfaces as a TypeError.
 */
export async function request(url: string, init: RequestInit, provider: ProviderId): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ProviderError(
      `Couldn't reach ${PROVIDER_LABEL[provider]}. If you're online, the API key is probably invalid or lacks access to this model (errors from this provider are hidden by the browser).`,
    );
  }
  if (!res.ok) throw await errorFrom(res, provider);
  return res;
}
