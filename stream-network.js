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

function fetchFromSource(source, url, method, range, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const connectionError = () => new TypeError(t('segment_connection_lost'));
    let port;
    try { port = chrome.tabs.connect(source.tabId, { name: 'source-fetch', ...source.target }); }
    catch { reject(connectionError()); return; }
    let bodyController;
    let finishPull;
    let responded = false;
    let closed = false;
    function finish(error) {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', abort);
      port.onMessage.removeListener(receive);
      port.onDisconnect.removeListener(disconnect);
      port.disconnect();
      if (!responded) reject(error);
      else if (error) bodyController?.error(error);
      finishPull?.();
    }
    function abort() { finish(signal.reason); }
    function disconnect() {
      chrome.runtime.lastError;
      finish(connectionError());
    }
    function send(message) {
      try { port.postMessage(message); }
      catch { finish(connectionError()); }
    }
    function receive(message) {
      try {
        if (message.type === 'error') {
          finish(connectionError());
        } else if (message.type === 'response' && !responded) {
          const body = message.body ? new ReadableStream({
            start(controller) { bodyController = controller; },
            pull() {
              return new Promise(resolve => {
                finishPull = resolve;
                send({ type: 'read' });
              });
            },
            cancel() { finish(); },
          }, { highWaterMark: 0 }) : null;
          const response = new Response(body, { status: message.status, headers: message.headers });
          Object.defineProperty(response, 'url', { value: message.url });
          responded = true;
          resolve(response);
          if (!body) finish();
        } else if (message.type === 'data' && finishPull) {
          bodyController.enqueue(Uint8Array.from(atob(message.bytes), char => char.charCodeAt(0)));
          const done = finishPull;
          finishPull = null;
          done();
        } else if (message.type === 'end' && finishPull) {
          bodyController.close();
          finish();
        }
      } catch (error) {
        finish(error);
      }
    }
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(disconnect);
    signal.addEventListener('abort', abort, { once: true });
    send({ type: 'open', url, method, range });
  });
}

export function makeFetch(signal, onSegment = () => {}, getTransfer = () => null, source = null) {
  return async (input, init, segment = false) => {
    const address = input instanceof Request ? input.url : String(input);
    resolveUrl(address);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const range = headers.get('range');
    const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    const fetchResource = async fetchSignal => {
      if (source && ['GET', 'HEAD'].includes(method) && [...headers.keys()].every(name => name === 'range')) {
        const pageResponse = await fetchFromSource(source, address, method, range, fetchSignal).catch(error => {
          fetchSignal.throwIfAborted();
          if (!(error instanceof TypeError)) throw error;
          return null;
        });
        if (pageResponse) {
          try {
            if (pageResponse.url) resolveUrl(pageResponse.url);
          } catch (error) {
            void pageResponse.body?.cancel().catch(() => {});
            throw error;
          }
          // A cross-origin response may hide Content-Range from the source page.
          if (pageResponse.status !== 206 || !range || pageResponse.headers.has('content-range')) return pageResponse;
          await pageResponse.body?.cancel();
        }
      }
      const response = await fetch(input, { ...init, credentials: 'include', signal: fetchSignal });
      if (response.url) resolveUrl(response.url);
      return response;
    };
    const transfer = segment && getTransfer();
    const response = transfer ? await transfer.request(fetchResource, combined) :
      await fetchResource(AbortSignal.any([combined, AbortSignal.timeout(60_000)]));
    if (segment && response.ok) onSegment(address, range);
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
