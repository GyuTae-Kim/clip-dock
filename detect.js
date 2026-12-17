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
  const replayVideos = new WeakSet();
  const startingCopies = new WeakSet();
  const copyName = window.frameElement?.getAttribute('data-clip-dock-copy') === window.name ? window.name : '';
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
    if (node instanceof HTMLVideoElement) {
      if (copyName) node.muted = true;
      videoNodes.add(node);
    }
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
    if (copyName) return;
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
  if (copyName) chrome.runtime.sendMessage({ type: 'copy-frame' }).catch(() => {});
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
    if (sender.url?.startsWith(chrome.runtime.getURL('job.html'))) {
      if (message.type === 'buffer-status') {
        const video = selectedVideo(message.url);
        if (!video || isProtected(video)) {
          respond({ ready: false });
          return false;
        }
        frameResult('replay', message.url).then(result => respond({ ready: result?.ready === true }));
        return true;
      }
      if (message.type === 'identify-copy') {
        (async () => {
          if (copyName && copyName === message.name) return identifyCopy(message.video);
          if (!message.jobId) return null;
          const verification = await chrome.runtime.sendMessage({
            type: 'verify-playback-window', id: message.jobId, name: message.name,
          });
          return verification?.owned ? identifyCopy(message.video) : null;
        })().then(respond, () => respond(null));
        return true;
      }
    }
    if (message.type === 'save-blob') {
      saveBlob(message).then(
        result => respond({ ok: true, ...result }),
        error => respond({ ok: false, error: error.message }),
      );
      return true;
    }
  });

  chrome.runtime.onConnect.addListener(port => {
    if (port.sender?.id !== chrome.runtime.id || !port.sender.url?.startsWith(chrome.runtime.getURL('job.html'))) return;
    if (port.name === 'playback-copy') {
      port.onMessage.addListener(function mount({ url, name }) {
        port.onMessage.removeListener(mount);
        const video = selectedVideo(url);
        if (copyName || !video || isProtected(video) || !/^https?:$/.test(location.protocol) ||
            typeof name !== 'string' || !/^clip-dock-[0-9a-f-]{36}$/.test(name)) {
          port.disconnect();
          return;
        }
        const frame = document.createElement('iframe');
        frame.name = name;
        frame.setAttribute('data-clip-dock-copy', name);
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
        frame.setAttribute('aria-hidden', 'true');
        frame.tabIndex = -1;
        frame.inert = true;
        // Keep the media frame laid out in the visible tab so Chrome starts loading it.
        frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;opacity:0;pointer-events:none;border:0';
        frame.src = location.href;
        port.onDisconnect.addListener(() => frame.remove());
        document.documentElement.append(frame);
      });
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
      collectVideo(message.url, message.controls === true, controller.signal, write, progress => {
        if (!controller.signal.aborted) port.postMessage({ type: 'progress', ...progress });
      }).then(
        result => { if (!controller.signal.aborted) port.postMessage({ type: 'ready', ...result }); },
        error => {
          if (!controller.signal.aborted) port.postMessage({
            type: 'error', message: error.message, retryable: error.retryable === true,
          });
        },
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

  function signature(video) {
    return {
      id: video.id,
      poster: video.poster,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
    };
  }

  async function identifyCopy(expected) {
    if (!expected) return null;
    const matches = [...videoNodes].filter(video => {
      if (!video.isConnected || video.srcObject || isProtected(video) ||
          !(video.currentSrc || video.src || video.querySelector('source[src]'))) return false;
      return !expected.duration || !Number.isFinite(video.duration) ||
        Math.abs(expected.duration - video.duration) <= Math.max(0.5, expected.duration * 0.005);
    });
    const matchingId = matches.filter(video => expected.id && video.id === expected.id);
    const matchingPoster = matches.filter(video => expected.poster && video.poster === expected.poster);
    const candidates = matchingId.length ? matchingId : matchingPoster.length ? matchingPoster : matches;
    if (candidates.length !== 1) return null;
    const video = candidates[0];
    const identified = matchingId.includes(video) || matchingPoster.includes(video);
    if (!identified && !expected.duration && (expected.id || expected.poster)) return null;
    video.muted = true;
    video.preload = 'auto';
    if (video.paused && !startingCopies.has(video)) {
      startingCopies.add(video);
      video.play().catch(() => {}).finally(() => startingCopies.delete(video));
    }

    const url = video.currentSrc || video.src;
    // Wait for metadata before assigning a background player to the download.
    if (isProtected(video) || !url.startsWith('blob:') || video.readyState < HTMLMediaElement.HAVE_METADATA) return null;
    if (!identified && expected.duration && !Number.isFinite(video.duration)) return null;
    const result = await frameResult('replay', url);
    if (!result?.buffered || !video.isConnected || selectedVideo(url) !== video || isProtected(video)) return null;
    replayVideos.add(video);
    return { url };
  }

  async function collectVideo(url, controls, signal, write, onProgress) {
    const video = selectedVideo(url);
    const maySeek = controls && replayVideos.has(video);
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
    let lastSeek = -Infinity;
    let lastCovered = 0;
    let lastProgress = performance.now();
    let refilledAt = -Infinity;

    function seek(time) {
      lastSeek = time;
      video.currentTime = time;
    }

    try {
      for (;;) {
        checkVideo();
        const data = await frameResult('buffer', url, signal, { session, ack, discard: maySeek });
        checkVideo();
        ack = false;
        if (data?.state === 'ready') {
          if (!Number.isFinite(data.duration) || data.duration <= 0 || !Array.isArray(data.tracks) ||
              !data.tracks.length || data.tracks.length > 2 || data.tracks.some(track =>
                typeof track.mime !== 'string' || !Number.isFinite(track.offset))) throw new Error(problems.format);
          return { duration: data.duration, tracks: data.tracks };
        }
        if (data?.state !== 'waiting') throw new Error(problems[data?.state] || problems.source);
        const { duration, covered, canSeek, dropped, parts } = data;
        onProgress({ duration, covered });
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
        }
        const idle = performance.now() - lastProgress;
        if (idle > 15_000) break;
        if (!ack && maySeek && canSeek && Number.isFinite(duration) && Number.isFinite(covered) && duration > 0.25) {
          const time = Math.min(duration - 0.05, covered + 0.16);
          if (time > lastSeek + 0.1) seek(time);
          else if (dropped && idle > 2000 && covered > refilledAt + 0.1 && covered + 0.24 < duration) {
            refilledAt = covered;
            const refill = await frameResult('refill', url, signal, { session, from: covered }, 1800);
            checkVideo();
            if (refill?.changed) {
              seek(Math.min(duration - 0.05, covered + 0.21));
              lastProgress = performance.now();
            }
          }
        }
        if (!ack) await nextBufferUpdate(signal);
      }
      const error = new Error(maySeek
        ? t('buffer_gap') + ' (CD-140-BUFFER-GAP)'
        : t('buffer_passive') + ' (CD-140-BUFFER-PASSIVE)');
      error.retryable = maySeek;
      throw error;
    } finally {
      window.postMessage({ signal: 'clip-dock-buffer-stop', token: session, url, session }, '*');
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
      return { stream: true, ...replay, video: signature(video) };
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
