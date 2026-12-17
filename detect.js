(() => {
  const t = key => chrome.i18n.getMessage(key);
  const videoNodes = new Set();
  const observedRoots = new WeakSet();
  const resources = new Set();
  const manifests = new Map();
  const videoKeys = new WeakMap();
  const mediaPieces = new Map();
  const observedResources = new Set();
  const encryptedVideos = new WeakSet();
  const resourcePattern = /\.(?:m3u8|mpd|mp4|m4v|webm|mov|ogv|mkv|avi|mpg|mpeg|flv)(?:[?#]|$)/i;
  let reportTimer;
  let lastSignature = '';
  let nextVideoKey = 0;

  function isProtected(video) {
    return Boolean(video.mediaKeys) || encryptedVideos.has(video);
  }

  function sourceUrls(video) {
    return [video.currentSrc, video.src, ...Array.from(video.querySelectorAll('source[src]'), source => source.src)]
      .filter(Boolean).map(url => url.split('#', 1)[0]);
  }

  function scheduleReport() {
    if (!reportTimer) reportTimer = setTimeout(report, 140);
  }

  function inspect(node) {
    if (node instanceof HTMLVideoElement) videoNodes.add(node);
    const root = (node instanceof HTMLElement && chrome.dom?.openOrClosedShadowRoot(node)) || node.shadowRoot;
    if (root && !observedRoots.has(root)) watch(root);
  }

  function scanTree(root) {
    if (root instanceof Element) inspect(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) inspect(walker.currentNode);
  }

  function watch(root) {
    observedRoots.add(root);
    for (const event of ['loadedmetadata', 'playing', 'emptied', 'encrypted']) {
      root.addEventListener(event, ({ target }) => {
        if (!(target instanceof HTMLVideoElement)) return;
        if (event === 'encrypted') encryptedVideos.add(target);
        videoNodes.add(target);
        scheduleReport();
      }, true);
    }
    new MutationObserver(records => {
      let changed = false;
      for (const record of records) {
        if (record.target instanceof Element) inspect(record.target);
        for (const node of record.addedNodes) {
          if (node instanceof Element) scanTree(node);
        }
        if (record.type === 'attributes' || record.removedNodes.length || record.addedNodes.length) changed = true;
      }
      if (changed && videoNodes.size) scheduleReport();
    }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'type'] });
    scanTree(root);
  }

  async function report() {
    clearTimeout(reportTimer);
    reportTimer = undefined;
    const videos = [];
    for (const video of videoNodes) {
      if (!video.isConnected) {
        videoNodes.delete(video);
        continue;
      }
      if (videos.length >= 24) continue;
      const activeUrl = video.currentSrc || video.src;
      const sources = activeUrl ? [{ url: activeUrl, mime: '' }] : [];
      if (!video.src && !activeUrl.startsWith('blob:')) {
        sources.push(...Array.from(video.querySelectorAll('source[src]'), source => ({ url: source.src, mime: source.type })));
      }
      if (!videoKeys.has(video)) videoKeys.set(video, ++nextVideoKey);
      const protectedPlayback = isProtected(video);
      videos.push({
        sources: sources.filter(source => source.url.length <= 8192).slice(0, 8),
        protected: protectedPlayback,
        width: video.videoWidth,
        height: video.videoHeight,
        player: videoKeys.get(video),
      });
    }
    const snapshot = { videos, resources: [...resources], manifests: [...manifests],
      pieces: [...mediaPieces].map(([url, pieces]) => [url, [...pieces]]) };
    const signature = JSON.stringify(snapshot);
    if (lastSignature === signature) return;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'frame-scan', ...snapshot });
      if (response?.ok) lastSignature = signature;
    } catch {
      // The browser may be reloading the extension or navigating away.
    }
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.signal === 'clip-dock-media-piece' && typeof data.blob === 'string' &&
        data.blob.startsWith('blob:') && data.blob.length <= 4096 && typeof data.segment === 'string' &&
        /^https?:\/\//.test(data.segment) && data.segment.length <= 4096) {
      if (!mediaPieces.has(data.blob)) {
        if (mediaPieces.size >= 24) mediaPieces.delete(mediaPieces.keys().next().value);
        mediaPieces.set(data.blob, new Set());
      }
      const pieces = mediaPieces.get(data.blob);
      if (pieces.size < 16 && !pieces.has(data.segment)) {
        pieces.add(data.segment);
        scheduleReport();
      }
      return;
    }
    if (data?.signal !== 'clip-dock-manifest' || typeof data.url !== 'string' || data.url.length > 8192 ||
        !['hls', 'dash'].includes(data.format)) return;
    const validLinks = list => Array.isArray(list) ? list.slice(0, 16).filter(url =>
      typeof url === 'string' && url.length <= 4096 && /^https?:\/\//.test(url)) : [];
    const variants = validLinks(data.variants);
    const segments = validLinks(data.segments);
    if (manifests.has(data.url) && !variants.length && !segments.length) return;
    manifests.set(data.url, [data.format, variants, segments]);
    if (manifests.size > 24) manifests.delete(manifests.keys().next().value);
    scheduleReport();
  });
  watch(document);
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (entry.name.length <= 4096 && ['fetch', 'xmlhttprequest'].includes(entry.initiatorType)) {
        if (!observedResources.has(entry.name)) observedResources.add(entry.name);
        if (observedResources.size > 2000) observedResources.delete(observedResources.values().next().value);
      }
      if (entry.name.length > 8192 || !resourcePattern.test(entry.name) || resources.has(entry.name)) continue;
      resources.add(entry.name);
      if (resources.size > 24) resources.delete(resources.values().next().value);
    }
    if (resources.size) scheduleReport();
  }).observe({ type: 'resource', buffered: true });
  window.addEventListener('pageshow', scheduleReport);

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === 'rescan') {
      scanTree(document);
      lastSignature = '';
      report().then(() => respond({ ok: true }));
      return true;
    }
    if (message.type === 'thumbnails') {
      respond({ items: thumbnails(message.items) });
      return false;
    }
    if (message.type === 'save-blob') {
      saveBlob(message).then(
        result => respond({ ok: true, ...result }),
        error => respond({ ok: false, error: error.message }),
      );
      return true;
    }
  });

  function serveSourceFetch(port) {
    const controller = new AbortController();
    let reader;
    let remaining;
    let started = false;
    let reading = false;
    port.onDisconnect.addListener(() => {
      controller.abort();
      void reader?.cancel().catch(() => {});
    });
    port.onMessage.addListener(async message => {
      try {
        if (message.type === 'open' && !started) {
          started = true;
          const url = new URL(message.url);
          const { method, range } = message;
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
              !['GET', 'HEAD'].includes(method) || (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))) {
            port.postMessage({ type: 'error' });
            return;
          }
          const response = await fetch(url.href, {
            method, headers: range ? { Range: range } : {},
            credentials: 'include', signal: controller.signal,
          });
          reader = response.ok ? response.body?.getReader() : null;
          if (!reader) void response.body?.cancel().catch(() => {});
          const headers = ['content-type', 'content-length', 'content-encoding', 'content-range',
            'accept-ranges', 'retry-after'].flatMap(name => {
            const value = response.headers.get(name);
            return value === null ? [] : [[name, value]];
          });
          port.postMessage({
            type: 'response', url: response.url, status: response.status,
            headers, body: Boolean(reader),
          });
        } else if (message.type === 'read' && reader && !reading) {
          reading = true;
          if (!remaining?.byteLength) {
            const { value, done } = await reader.read();
            if (done) {
              port.postMessage({ type: 'end' });
              return;
            }
            remaining = value;
          }
          const chunk = remaining.subarray(0, 256 * 1024);
          remaining = remaining.subarray(chunk.byteLength);
          // Send bounded chunks over both JSON and structured-clone extension messaging.
          let bytes = '';
          for (let offset = 0; offset < chunk.length; offset += 8192) {
            bytes += String.fromCharCode(...chunk.subarray(offset, offset + 8192));
          }
          port.postMessage({ type: 'data', bytes: btoa(bytes) });
        }
      } catch {
        if (!controller.signal.aborted) port.postMessage({ type: 'error' });
      } finally {
        reading = false;
      }
    });
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.sender?.id !== chrome.runtime.id || !port.sender.url?.startsWith(chrome.runtime.getURL('job.html'))) return;
    if (port.name === 'source-fetch') {
      serveSourceFetch(port);
      return;
    }
    if (port.name !== 'buffered-video') return;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    port.onDisconnect.addListener(disconnect);
    function start(message) {
      port.onMessage.removeListener(start);
      if (message?.type !== 'collect' || typeof message.url !== 'string') {
        port.disconnect();
        return;
      }
      function write(parts) {
        const { signal } = controller;
        return new Promise((resolve, reject) => {
          const cleanup = () => {
            port.onMessage.removeListener(acknowledged);
            signal.removeEventListener('abort', aborted);
          };
          const acknowledged = response => {
            if (response?.type !== 'written') return;
            cleanup();
            resolve();
          };
          const aborted = () => { cleanup(); reject(signal.reason); };
          if (signal.aborted) {
            aborted();
            return;
          }
          port.onMessage.addListener(acknowledged);
          signal.addEventListener('abort', aborted, { once: true });
          try {
            port.postMessage({ type: 'parts', parts });
          } catch (error) {
            cleanup();
            reject(error);
          }
        });
      }
      collectVideo(message.url, controller.signal, write, progress => {
        if (!controller.signal.aborted) port.postMessage({ type: 'progress', ...progress });
      }).then(
        result => { if (!controller.signal.aborted) port.postMessage({ type: 'ready', ...result }); },
        error => { if (!controller.signal.aborted) port.postMessage({ type: 'error', message: error.message }); },
      ).catch(() => {});
    }
    port.onMessage.addListener(start);
  });

  function frameResult(name, url, signal, fields = {}, wait = 800) {
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        window.removeEventListener('message', receive);
      };
      const abort = () => { cleanup(); reject(signal.reason); };
      const receive = event => {
        if (event.source !== window || event.origin !== window.origin) return;
        const data = event.data;
        if (data?.signal !== 'clip-dock-' + name + '-result' || data.token !== token) return;
        cleanup();
        resolve(data);
      };
      const timeout = setTimeout(() => { cleanup(); resolve(null); }, wait);
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      window.addEventListener('message', receive);
      window.postMessage({ signal: 'clip-dock-' + name + '-request', token, url, ...fields }, '*');
    });
  }

  function nextBufferUpdate(signal) {
    return new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 400);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
  }

  function selectedVideo(url) {
    return [...videoNodes].find(video => video.isConnected && (video.currentSrc || video.src) === url);
  }

  function canSeekTo(video, time) {
    const ranges = video.seekable;
    for (let index = 0; index < ranges.length; index++) {
      if (ranges.start(index) <= time && time <= ranges.end(index)) return true;
    }
    return false;
  }

  function takePlaybackControl(video) {
    const position = video.currentTime;
    const wasPaused = video.paused;
    const muteDuringScan = !wasPaused && !video.muted;
    let target = position;
    let active = true;
    const input = event => { if (event.isTrusted) active = false; };
    const seeking = () => { if (Math.abs(video.currentTime - target) > 0.24) active = false; };
    video.addEventListener('seeking', seeking);
    video.addEventListener('pointerdown', input, true);
    video.addEventListener('keydown', input, true);
    if (muteDuringScan) video.muted = true;
    return {
      get active() { return active; },
      seek(time) {
        target = time;
        video.currentTime = time;
      },
      restore(sameVideo) {
        video.removeEventListener('seeking', seeking);
        video.removeEventListener('pointerdown', input, true);
        video.removeEventListener('keydown', input, true);
        if (muteDuringScan) video.muted = false;
        if (!sameVideo || !active || (video.seeking && Math.abs(video.currentTime - target) > 0.24)) return;
        video.currentTime = position;
        if (wasPaused && !video.paused) video.pause();
        if (!wasPaused && video.paused) void video.play().catch(() => {});
      },
    };
  }

  async function collectVideo(url, signal, write, onProgress) {
    const video = selectedVideo(url);
    const stillSelected = () => video?.isConnected && (video.currentSrc || video.src) === url;
    const checkVideo = () => {
      if (!stillSelected()) throw new Error(t('player_changed'));
      if (isProtected(video)) throw new Error(t('protected_video'));
    };
    const problems = {
      busy: t('buffer_busy') + ' (CD-132-BUFFER-BUSY)',
      format: t('buffer_format') + ' (CD-132-BUFFER-FORMAT)',
      source: t('buffer_source') + ' (CD-132-BUFFER-SOURCE)',
      unavailable: t('buffer_unavailable') + ' (CD-140-BUFFER-TYPE)',
      storage: t('buffer_storage') + ' (CD-140-BUFFER-STORAGE)',
    };
    const session = crypto.getRandomValues(new Uint32Array(4)).join('-');
    let ack = false;
    let lastCovered = 0;
    let lastProgress = performance.now();
    const seekOffsets = [0.16, 0.4, 0.8];
    let nextSeek = lastProgress + 1800;
    let seekAttempts = 0;
    let playbackControl;
    try {
      for (;;) {
        checkVideo();
        const data = await frameResult('buffer', url, signal, { session, ack });
        checkVideo();
        ack = false;
        if (data?.state === 'ready') {
          if (!Number.isFinite(data.duration) || data.duration <= 0 || !Array.isArray(data.tracks) ||
              !data.tracks.length || data.tracks.length > 2 || data.tracks.some(track =>
                typeof track.mime !== 'string' || !Number.isFinite(track.offset))) throw new Error(problems.format);
          return { duration: data.duration, tracks: data.tracks };
        }
        if (data?.state !== 'waiting') throw new Error(problems[data?.state] || problems.source);
        const { duration, covered, parts } = data;
        onProgress({ duration, covered, seeking: playbackControl?.active === true });
        if (parts?.length) {
          if (!Array.isArray(parts) || parts.some(({ blob }) => !(blob instanceof Blob) || !blob.size)) {
            throw new Error(problems.format);
          }
          await write(parts);
          ack = true;
          lastProgress = performance.now();
        }
        if (covered > lastCovered + 0.1) {
          lastCovered = covered;
          lastProgress = performance.now();
          nextSeek = lastProgress + (playbackControl ? 350 : 1800);
          seekAttempts = 0;
        }
        const now = performance.now();
        if (now - lastProgress > 15_000) break;
        if (!ack && playbackControl?.active !== false && (playbackControl || !video.seeking) &&
            Number.isFinite(duration) && covered + 0.24 < duration &&
            now >= nextSeek && seekAttempts < seekOffsets.length) {
          const time = Math.min(duration - 0.05, covered + seekOffsets[seekAttempts++]);
          nextSeek = now + 2500;
          if (canSeekTo(video, time)) {
            playbackControl ??= takePlaybackControl(video);
            playbackControl.seek(time);
          }
        }
        if (!ack) await nextBufferUpdate(signal);
      }
      throw new Error(playbackControl?.active
        ? t('buffer_gap') + ' (CD-140-BUFFER-GAP)'
        : t('buffer_passive') + ' (CD-140-BUFFER-PASSIVE)');
    } finally {
      window.postMessage({ signal: 'clip-dock-buffer-stop', token: session, url, session }, '*');
      playbackControl?.restore(stillSelected());
    }
  }

  function posterUrl(value, base) {
    if (!value || value.length > 96000) return '';
    if (/^data:image\/(?:jpeg|png|webp|gif|avif);base64,[A-Za-z0-9+/]+=*$/i.test(value)) return value;
    try {
      const url = new URL(value, base);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 8192) return url.href;
    } catch {
      // Invalid or unavailable poster.
    }
    return '';
  }

  function currentFrame(video) {
    if (isProtected(video) || video.srcObject || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
        !video.videoWidth || !video.videoHeight) return '';
    const scale = Math.min(1, 320 / video.videoWidth, 180 / video.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    try {
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) return '';
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.78);
    } catch {
      // Cross-origin playback can be readable on screen while remaining inaccessible to canvas.
      return '';
    }
  }

  function thumbnails(items) {
    const videos = [...videoNodes].filter(video => video.isConnected).slice(0, 24);
    const playable = videos.filter(video => !video.srcObject &&
      (video.currentSrc || video.src || video.querySelector('source[src]') || video.poster));
    const streamPlayer = playable.length === 1 && /^blob:/.test(playable[0].currentSrc || playable[0].src)
      ? playable[0] : null;
    const sources = new Map();
    for (const video of playable) {
      for (const url of sourceUrls(video)) {
        const previous = sources.get(url);
        if (!previous || (previous.paused && !video.paused) || previous.readyState < video.readyState) sources.set(url, video);
      }
    }
    const ogVideo = document.querySelector('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[property="og:type"][content^="video" i]');
    const ogImage = ogVideo && document.querySelector('meta[property="og:image:secure_url"], meta[property="og:image"]')?.content;
    const previews = new Map();
    return items.slice(0, 12).flatMap(({ id, stream }) => {
      const video = sources.get(id.split('#', 1)[0]) || (stream ? streamPlayer : null);
      if (!video) return [];
      if (!previews.has(video)) {
        const frame = currentFrame(video);
        const poster = frame ? '' : posterUrl(video.poster || (playable.length === 1 ? ogImage : ''), video.baseURI);
        previews.set(video, frame || poster);
      }
      const src = previews.get(video);
      return src ? [{ id, src }] : [];
    });
  }

  async function saveBlob({ url, filename }) {
    const video = selectedVideo(url);
    if (!video || !url.startsWith('blob:') || isProtected(video)) {
      throw new Error(t('player_file_unavailable'));
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (!response?.ok) {
      const replay = await replayPlan(url);
      if (!video.isConnected || (video.currentSrc || video.src) !== url || isProtected(video)) {
        throw new Error(t('player_file_unavailable'));
      }
      return { stream: true, ...replay, duration: Number.isFinite(video.duration) ? video.duration : 0 };
    }
    response.body?.cancel().catch(() => {});
    const mime = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    const extensions = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
      'video/ogg': 'ogv', 'video/x-matroska': 'mkv', 'video/x-m4v': 'mp4' };
    if (mime && mime !== 'application/octet-stream' && !mime.startsWith('video/')) {
      throw new Error(t('blob_missing'));
    }
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = extensions[mime] && !filename.toLowerCase().endsWith('.' + extensions[mime])
      ? filename + '.' + extensions[mime] : filename;
    anchor.click();
    return {};
  }

  async function replayPlan(url) {
    const data = await frameResult('replay', url);
    const buffered = data?.buffered === true;
    if (!data || ['pending', 'source', 'untracked'].includes(data.reason)) {
      return { reason: data?.reason || 'source', buffered };
    }
    const tracks = data.tracks;
    if (!Array.isArray(tracks) || tracks.length > 2 || !tracks.every(track =>
      Array.isArray(track.segments) && track.segments.length <= 1500 &&
      track.segments.every(segment => observedResources.has(segment.url) ||
        performance.getEntriesByName(segment.url, 'resource').some(entry =>
          ['fetch', 'xmlhttprequest'].includes(entry.initiatorType))))) {
      return { reason: 'untracked', buffered };
    }
    return { tracks, buffered };
  }
})();
