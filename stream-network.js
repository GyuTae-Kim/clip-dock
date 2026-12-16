import { t } from './i18n.js';
import { httpUrl, isYouTubeUrl } from './media.js';

export class YouTubeDownloadError extends Error {
  constructor() {
    super(t('youtube_unavailable'));
  }
}

export function resolveUrl(value, base) {
  const url = httpUrl(value, base);
  if (!url) throw new Error(t('non_http_playlist_url'));
  if (isYouTubeUrl(url)) throw new YouTubeDownloadError();
  return url.href;
}

export function makeFetch(signal, onSegment = () => {}, getTransfer = () => null) {
  return async (input, init, segment = false) => {
    const address = input instanceof Request ? input.url : String(input);
    resolveUrl(address);
    const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    const fetchResource = async fetchSignal => {
      const response = await fetch(input, { ...init, credentials: 'include', signal: fetchSignal });
      if (response.url) resolveUrl(response.url);
      return response;
    };
    const transfer = segment && getTransfer();
    const response = transfer ? await transfer.request(fetchResource, combined) :
      await fetchResource(AbortSignal.any([combined, AbortSignal.timeout(60_000)]));
    if (segment && response.ok) onSegment(address, new Headers(init?.headers).get('range'));
    return response;
  };
}

export async function manifestText(url, request) {
  const response = await request(url);
  if (!response.ok) throw new Error(t('playlist_http_error', response.status));
  if (!response.body) throw new Error(t('empty_playlist_response'));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error(t('playlist_size_limit'));
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { text: text + decoder.decode(), url: response.url || url };
}
