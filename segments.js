import { t } from './i18n.js';

const retryableStatus = new Set([408, 429, 500, 502, 503, 504]);
const timeout = 60_000;

function wait(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function delay(ms, signal) {
  let timer;
  return wait(new Promise(resolve => { timer = setTimeout(resolve, ms); }), signal)
    .finally(() => clearTimeout(timer));
}

function retryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.max(0, (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()) || 0);
}

class SegmentNetworkError extends Error {
  constructor(message, retryDelay = 0) {
    super(message);
    this.retryDelay = retryDelay;
  }
}

function temporaryReadError() {
  return new SegmentNetworkError(t('segment_connection_lost'));
}

async function spool(response, directory, refresh, signal) {
  const name = crypto.randomUUID();
  const handle = await directory.getFileHandle(name, { create: true });
  const remove = () => directory.removeEntry(name).catch(() => {});
  let writer;
  const reader = response.body.getReader();
  try {
    writer = await handle.createWritable();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw temporaryReadError(); });
      if (done) break;
      refresh();
      received += value.byteLength;
      await writer.write(value);
    }
    const length = Number(response.headers.get('content-length'));
    const encoding = response.headers.get('content-encoding');
    if (length > 0 && (!encoding || encoding === 'identity') && length !== received) {
      throw temporaryReadError();
    }
    signal.throwIfAborted();
    await writer.close();
    const file = await handle.getFile();
    const data = file.stream().getReader();
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await data.read();
          if (chunk.done) {
            controller.close();
            await remove();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          controller.error(error);
          await remove();
        }
      },
      async cancel() {
        try { await data.cancel(); }
        finally { await remove(); }
      },
    });
    return new Response(body, { headers: response.headers, status: response.status });
  } catch (error) {
    await writer?.abort().catch(() => {});
    await remove();
    throw error;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class SegmentTransfer {
  constructor(id, onPause) {
    this.name = 'network-parts-' + id;
    this.onPause = onPause;
    this.finished = new AbortController();
  }

  pause(reason = '') {
    if (this.pending) return;
    this.pending = new Promise(resolve => { this.unpause = resolve; });
    this.onPause(true, reason);
  }

  resume() {
    if (!this.pending) return;
    this.pending = null;
    this.unpause();
    this.onPause(false);
  }

  async wait(signal) {
    while (this.pending) await wait(this.pending, signal);
    signal.throwIfAborted();
  }

  async request(fetchSegment, signal) {
    signal = AbortSignal.any([signal, this.finished.signal]);
    let failures = 0;
    for (;;) {
      await this.wait(signal);
      try {
        return await this.receive(fetchSegment, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof SegmentNetworkError)) throw error;
        if (++failures >= 3) {
          this.pause(error.message);
          await this.wait(signal);
          failures = 0;
        }
        const backoff = Math.max(error.retryDelay, 500 * (2 ** Math.max(0, failures - 1)));
        const resumeAt = Date.now() + backoff;
        while (Date.now() < resumeAt) await delay(Math.min(60_000, resumeAt - Date.now()), signal);
      }
    }
  }

  async receive(fetchSegment, signal) {
    const stalled = new AbortController();
    const requestSignal = AbortSignal.any([signal, stalled.signal]);
    let timer;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), timeout);
    };
    refresh();
    try {
      const response = await fetchSegment(requestSignal).catch(error => {
        if (stalled.signal.aborted || error instanceof TypeError) throw temporaryReadError();
        throw error;
      });
      if (retryableStatus.has(response.status)) {
        void response.body?.cancel().catch(() => {});
        throw new SegmentNetworkError(t('segment_http_error', response.status),
          retryAfter(response.headers.get('retry-after')));
      }
      if (!response.ok || !response.body || /^(?:text\/html|application\/json|text\/xml)/i.test(
        response.headers.get('content-type') || '')) return response;
      refresh();
      return await navigator.locks.request(this.name, { mode: 'shared', signal: requestSignal }, async () => {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle(this.name, { create: true });
        return spool(response, directory, refresh, requestSignal);
      });
    } catch (error) {
      if (stalled.signal.aborted && !signal.aborted && error.name === 'AbortError') throw temporaryReadError();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async clear() {
    this.finished.abort();
    this.resume();
    await navigator.locks.request(this.name, async () => {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(this.name, { recursive: true }).catch(error => {
        if (error.name !== 'NotFoundError') console.warn(error);
      });
    });
  }
}
