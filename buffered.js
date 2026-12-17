import { t } from './i18n.js';
import { BlobSource, Input, MATROSKA, MP4 } from './vendor/mediabunny.min.mjs';
import { httpUrl } from './media.js';
import { writeMovie } from './mux.js';

function collect(playback, signal, onProgress, onParts) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const port = chrome.tabs.connect(playback.tabId, { name: 'buffered-video', ...playback.target });
    let pending = Promise.resolve();
    let finished = false;
    function finish(error, result) {
      if (finished) return;
      finished = true;
      port.onMessage.removeListener(receive);
      port.onDisconnect.removeListener(closed);
      signal.removeEventListener('abort', cancel);
      port.disconnect();
      pending.then(
        () => error ? reject(error) : resolve(result),
        writeError => reject(error || writeError),
      );
    }
    function receive(message) {
      if (message.type === 'progress') onProgress(message);
      else if (message.type === 'parts') {
        pending = onParts(message.parts).then(() => { if (!finished) port.postMessage({ type: 'written' }); });
        pending.catch(finish);
      } else if (message.type === 'ready') finish(null, message);
      else if (message.type === 'error') finish(Object.assign(new Error(message.message), { retryable: message.retryable === true }));
    }
    function closed() {
      chrome.runtime.lastError;
      const error = new Error(t('buffer_tab_closed') + ' (CD-132-BUFFER-TAB)');
      error.retryable = playback.controls === true;
      finish(error);
    }
    function cancel() { finish(signal.reason); }
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(closed);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      port.postMessage({ type: 'collect', url: playback.url, controls: playback.controls === true });
    } catch (error) {
      finish(error);
    }
  });
}

function findOriginalFrame(frames, playback) {
  const frame = frames.find(item => item.frameId === playback.frameId);
  return frame && (!playback.target.documentId || frame.documentId === playback.target.documentId) ? frame : null;
}

function framePath(frames, frame, exact = false) {
  const path = [];
  for (let current = frame; current?.parentFrameId >= 0; current = frames.find(item => item.frameId === current.parentFrameId)) {
    const url = httpUrl(current.url);
    path.unshift(url && !exact ? url.origin + url.pathname : current.url);
  }
  return path.join('\n');
}

async function playbackCopy(tabId, original, query, findFrames, signal) {
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
    const candidates = frames?.length ? findFrames(frames) : [];
    if (!candidates) return null;
    for (const frame of candidates) {
      if (frame.errorOccurred) continue;
      const target = frame.documentId ? { documentId: frame.documentId } : { frameId: frame.frameId };
      let timeout;
      const response = chrome.tabs.sendMessage(tabId, {
        type: 'identify-copy', video: original.video, ...query,
      }, target).catch(() => null);
      const unavailable = new Promise(resolve => { timeout = setTimeout(resolve, 1500, null); });
      const result = await Promise.race([response, unavailable]);
      clearTimeout(timeout);
      if (result?.url?.startsWith('blob:')) return { tabId, target, url: result.url, controls: true };
    }
    await new Promise(resolve => setTimeout(resolve, 350));
  }
  return null;
}

async function collectFrameCopy(playback, signal, onProgress, onParts) {
  signal.throwIfAborted();
  const name = 'clip-dock-' + crypto.randomUUID();
  const port = chrome.tabs.connect(playback.tabId, { name: 'playback-copy', ...playback.target });
  const disconnected = new AbortController();
  port.onDisconnect.addListener(() => {
    chrome.runtime.lastError;
    disconnected.abort();
  });
  try {
    port.postMessage({ url: playback.url, name });
    const copy = await playbackCopy(playback.tabId, playback, { name }, frames => {
      const parent = findOriginalFrame(frames, playback);
      return parent && frames.filter(frame => frame.parentFrameId === parent.frameId && frame.url === parent.url);
    }, AbortSignal.any([signal, disconnected.signal]));
    if (copy) return await collect(copy, signal, onProgress, onParts);
  } catch (error) {
    if (!disconnected.signal.aborted) throw error;
  } finally {
    port.disconnect();
  }
  return null;
}

async function collectWindowCopy(id, playback, signal, onProgress, onParts) {
  signal.throwIfAborted();
  const frames = await chrome.webNavigation.getAllFrames({ tabId: playback.tabId }).catch(() => null);
  const original = frames && findOriginalFrame(frames, playback);
  if (!original) return null;
  const path = framePath(frames, original);
  const exact = framePath(frames, original, true);
  const helper = await chrome.runtime.sendMessage({ type: 'open-playback-window', id }).catch(() => null);
  if (!helper?.ok || !Number.isInteger(helper.tabId)) return null;
  try {
    const copy = await playbackCopy(helper.tabId, playback, { name: helper.name, jobId: id }, frames => {
      const matches = frames.filter(frame => framePath(frames, frame) === path);
      if (matches.length <= 1) return matches;
      const exactMatches = matches.filter(frame => framePath(frames, frame, true) === exact);
      return exactMatches.length === 1 ? exactMatches : [];
    }, signal);
    return copy ? await collect(copy, signal, onProgress, onParts) : null;
  } finally {
    await chrome.runtime.sendMessage({ type: 'close-playback-window', id }).catch(() => {});
  }
}

async function collectWithoutMovingOriginal(id, playback, signal, onProgress, onParts, resetParts) {
  const state = await chrome.tabs.sendMessage(playback.tabId, {
    type: 'buffer-status', url: playback.url,
  }, playback.target).catch(() => null);
  if (state?.ready) return collect(playback, signal, onProgress, onParts);

  for (const attempt of [
    () => collectFrameCopy(playback, signal, onProgress, onParts),
    () => collectWindowCopy(id, playback, signal, onProgress, onParts),
  ]) {
    signal.throwIfAborted();
    try {
      const result = await attempt();
      if (result) return result;
    } catch (error) {
      if (signal.aborted || !error.retryable) throw error;
      await resetParts();
    }
  }
  return collect(playback, signal, onProgress, onParts);
}

export async function saveBuffered(id, playback, file, signal, onProgress, onWrite) {
  const root = await navigator.storage.getDirectory();
  const name = 'buffer-parts-' + id;
  await navigator.locks.request(name, { signal }, async () => {
    const directory = await root.getDirectoryHandle(name, { create: true });
    const stored = new Map();
    const inputs = [];
    async function resetParts() {
      await Promise.allSettled([...stored.values()].map(({ writer }) => writer.abort()));
      stored.clear();
    }
    async function writeParts(parts) {
      if (!Array.isArray(parts)) throw new Error(t('buffer_transfer_failed') + ' (CD-132-BUFFER-TRANSFER)');
      for (const { index, key, blob } of parts) {
        signal.throwIfAborted();
        if (![0, 1].includes(index) || !(blob instanceof Blob) || !blob.size ||
            !(key === null || typeof key === 'bigint' || Number.isSafeInteger(key))) {
          throw new Error(t('buffer_transfer_failed') + ' (CD-132-BUFFER-TRANSFER)');
        }
        if (!stored.has(index)) {
          const handle = await directory.getFileHandle(String(index), { create: true });
          stored.set(index, { handle, writer: await handle.createWritable({ mode: 'exclusive' }), ranges: new Map(), size: 0 });
        }
        const track = stored.get(index);
        if (!track.ranges.has(key)) {
          await track.writer.write(blob);
          track.ranges.set(key, [track.size, track.size + blob.size]);
          track.size += blob.size;
        }
      }
    }
    try {
      const { duration, tracks } = await collectWithoutMovingOriginal(id, playback, signal, onProgress, writeParts, resetParts);
      if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(tracks) ||
          tracks.length < 1 || tracks.length > 2 || tracks.length !== stored.size) {
        throw new Error(t('buffer_empty') + ' (CD-132-BUFFER-TRANSFER)');
      }
      for (const [index, { offset, mime }] of tracks.entries()) {
        signal.throwIfAborted();
        const { handle, writer, ranges } = stored.get(index);
        await writer.close();
        const data = await handle.getFile();
        const order = [...ranges].sort(([a], [b]) => a === null ? -1 : b === null ? 1 : a < b ? -1 : a > b ? 1 : 0);
        const blob = new Blob(order.map(([, [start, end]]) => data.slice(start, end)), { type: mime });
        inputs.push({ input: new Input({ source: new BlobSource(blob), formats: [MP4, MATROSKA] }), offset, mime });
      }
      const output = [];
      for (const { input, offset, mime } of inputs) {
        const video = mime.startsWith('video/') ? await input.getPrimaryVideoTrack() : null;
        const audio = await input.getPrimaryAudioTrack();
        if (video) output.push({ track: video, offset });
        if (audio && (!video || inputs.length === 1)) output.push({ track: audio, offset });
        if (mime.startsWith('video/') ? !video : !audio) throw new Error(t('buffer_no_track'));
      }
      onWrite();
      await writeMovie(output, file, signal, () => {}, duration);
    } catch (error) {
      if (error.name === 'QuotaExceededError') throw new Error(t('buffer_disk_full') + ' (CD-132-BUFFER-DISK)');
      throw error;
    } finally {
      for (const { input } of inputs) input.dispose();
      await resetParts();
      await root.removeEntry(name, { recursive: true }).catch(console.warn);
    }
  });
}
