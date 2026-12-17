(() => {
  if (!window.MediaSource || !window.SourceBuffer) return;

  const mediaSources = new Map();
  const blobSources = new WeakMap();
  const declaredDurations = new WeakMap();
  const buffers = new WeakMap();
  const responses = new WeakMap();
  const xhrMethods = new WeakMap();
  const networkBytes = new WeakMap();
  const maxPieces = 1500;

  function recipe(url, status, contentRange, length) {
    if (!/^https?:\/\//.test(url) || url.length > 4096 || !length) return null;
    if (status === 200) return { url, range: null, length };
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange || '');
    if (status === 206 && match && Number(match[2]) - Number(match[1]) + 1 === length) {
      const total = Number(match[3]);
      return {
        url, range: match[1] + '-' + match[2], length,
        ...(Number.isSafeInteger(total) && total > Number(match[2]) ? { total } : {}),
      };
    }
    return null;
  }

  const nativeFetch = window.fetch;
  window.fetch = function (...args) {
    const result = Reflect.apply(nativeFetch, this, args);
    const method = args[1]?.method || (args[0] instanceof Request ? args[0].method : 'GET');
    if (String(method).toUpperCase() === 'GET') {
      result.then(response => {
        if (response.ok) responses.set(response, response.url);
      }, () => {}).catch(() => {});
    }
    return result;
  };

  const nativeArrayBuffer = Response.prototype.arrayBuffer;
  Response.prototype.arrayBuffer = function (...args) {
    const result = Reflect.apply(nativeArrayBuffer, this, args);
    const url = responses.get(this);
    if (url) {
      result.then(bytes => {
        const piece = recipe(url, this.status, this.headers.get('content-range'), bytes.byteLength);
        if (piece) networkBytes.set(bytes, piece);
      }, () => {}).catch(() => {});
    }
    return result;
  };

  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (...args) {
    const result = Reflect.apply(nativeOpen, this, args);
    xhrMethods.set(this, String(args[0]).toUpperCase());
    return result;
  };

  const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
  if (descriptor?.configurable && descriptor.get) {
    Object.defineProperty(XMLHttpRequest.prototype, 'response', {
      ...descriptor,
      get() {
        const response = Reflect.apply(descriptor.get, this, []);
        if (response instanceof ArrayBuffer && this.readyState === XMLHttpRequest.DONE && xhrMethods.get(this) === 'GET') {
          const piece = recipe(this.responseURL, this.status, this.getResponseHeader('content-range'), response.byteLength);
          if (piece) networkBytes.set(response, piece);
        }
        return response;
      },
    });
  }

  const nativeCreateUrl = URL.createObjectURL;
  URL.createObjectURL = function (...args) {
    const url = Reflect.apply(nativeCreateUrl, this, args);
    if (args[0] instanceof MediaSource) {
      mediaSources.set(url, new WeakRef(args[0]));
      blobSources.set(args[0], { url, linked: new Set() });
      if (mediaSources.size > 24) mediaSources.delete(mediaSources.keys().next().value);
    }
    return url;
  };

  const duration = Object.getOwnPropertyDescriptor(MediaSource.prototype, 'duration');
  if (duration?.configurable && duration.set) {
    Object.defineProperty(MediaSource.prototype, 'duration', {
      ...duration,
      set(value) {
        Reflect.apply(duration.set, this, [value]);
        const declared = this.duration;
        if (Number.isFinite(declared) && declared > 0 && [...this.sourceBuffers].every(buffer =>
          !buffer.buffered.length || buffer.buffered.end(buffer.buffered.length - 1) + 0.25 < declared)) {
          declaredDurations.set(this, declared);
        } else if (declaredDurations.get(this) !== declared) {
          declaredDurations.delete(this);
        }
      },
    });
  }

  const nativeAddBuffer = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (...args) {
    const buffer = Reflect.apply(nativeAddBuffer, this, args);
    const track = { source: this, mime: String(args[0]).split(';', 1)[0].toLowerCase(), pieces: [], valid: true };
    buffers.set(buffer, track);
    clipDockMseBuffer.add(this, buffer, track.mime);
    buffer.addEventListener('error', () => { track.valid = false; });
    return buffer;
  };

  const nativeAppend = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (...args) {
    const result = Reflect.apply(nativeAppend, this, args);
    try {
      clipDockMseBuffer.append(this, args[0]);
    } catch {
      clipDockMseBuffer.change(this);
    }
    const track = buffers.get(this);
    if (!track?.valid) return result;
    const value = args[0];
    const bytes = ArrayBuffer.isView(value) && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
      ? value.buffer : value;
    const piece = networkBytes.get(bytes);
    if (!piece || track.pieces.length >= maxPieces || this.mode !== 'segments' ||
        this.timestampOffset !== 0 || this.appendWindowStart !== 0 || this.appendWindowEnd !== Infinity) {
      track.valid = false;
      track.pieces.length = 0;
    } else {
      track.pieces.push(piece);
      const blob = blobSources.get(track.source);
      if (blob && track.mime.startsWith('video/') && blob.linked.size < 16 && !blob.linked.has(piece.url)) {
        blob.linked.add(piece.url);
        window.postMessage({ signal: 'clip-dock-media-piece', blob: blob.url, segment: piece.url }, '*');
      }
    }
    return result;
  };

  if (SourceBuffer.prototype.changeType) {
    const nativeChange = SourceBuffer.prototype.changeType;
    SourceBuffer.prototype.changeType = function (...args) {
      const result = Reflect.apply(nativeChange, this, args);
      const track = buffers.get(this);
      clipDockMseBuffer.change(this);
      if (track) {
        track.valid = false;
        track.pieces.length = 0;
      }
      return result;
    };
  }

  function resourceRanges(pieces) {
    const first = pieces[0];
    if (!first.total || !pieces.some(piece => piece.range?.startsWith('0-')) ||
        pieces.some(piece => piece.url !== first.url || piece.total !== first.total || !piece.range)) return null;
    const size = 8 * 1024 * 1024;
    const count = Math.ceil(first.total / size);
    if (count > maxPieces) return null;
    return Array.from({ length: count }, (_, index) => {
      const start = size * index;
      const end = Math.min(start + size, first.total) - 1;
      return { url: first.url, range: start + '-' + end, length: end - start + 1, total: first.total };
    });
  }

  function replayPlan(source) {
    if (!source) return { reason: 'source' };
    const duration = source.duration;
    const ended = source.readyState === 'ended';
    const declared = declaredDurations.get(source);
    if (source.readyState === 'closed' || !Number.isFinite(duration) || duration <= 0) return { reason: 'pending' };
    const tracks = [];
    for (const buffer of source.sourceBuffers) {
      const track = buffers.get(buffer);
      if (!track?.valid || !track.pieces.length || !/^(?:video|audio)\/(?:mp4|webm)$/.test(track.mime)) {
        return { reason: 'untracked' };
      }
      const time = buffer.buffered;
      if (buffer.updating || !time.length) return { reason: 'pending' };
      const fullBuffer = (ended || declared && Math.abs(declared - duration) <= 0.25) &&
        time.length === 1 && time.start(0) <= 0.25 && time.end(0) + 0.25 >= duration;
      const fullResource = declared ? resourceRanges(track.pieces) : null;
      const segments = fullResource || (fullBuffer ? track.pieces : null);
      if (!segments) return { reason: 'pending' };
      tracks.push({ mime: track.mime, segments, expectedDuration: fullResource ? declared : null });
    }
    if (tracks.filter(track => track.mime.startsWith('video/')).length !== 1 || tracks.length > 2 ||
        tracks.reduce((count, track) => count + track.segments.length, 0) > maxPieces) return { reason: 'untracked' };
    return { tracks };
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== window.origin) return;
    const data = event.data;
    if (typeof data?.token !== 'string' || typeof data.url !== 'string') return;
    const source = mediaSources.get(data.url)?.deref();
    if (data.signal === 'clip-dock-replay-request') {
      const capture = source ? clipDockMseBuffer.snapshot(source, declaredDurations.get(source)) : null;
      window.postMessage({
        signal: 'clip-dock-replay-result', token: data.token, ...replayPlan(source),
        buffered: ['ready', 'waiting'].includes(capture?.state),
        ready: capture?.state === 'ready',
      }, '*');
    } else if (data.signal === 'clip-dock-buffer-request') {
      const result = source ? clipDockMseBuffer.snapshot(source, declaredDurations.get(source), data.session, data.ack, data.discard === true)
        : { state: 'source' };
      window.postMessage({ signal: 'clip-dock-buffer-result', token: data.token, ...result }, '*');
    } else if (data.signal === 'clip-dock-buffer-stop' && source) {
      clipDockMseBuffer.stop(source, data.session);
    } else if (data.signal === 'clip-dock-refill-request' && source && Number.isFinite(data.from)) {
      clipDockMseBuffer.refill(source, data.session, data.from).then(
        changed => window.postMessage({ signal: 'clip-dock-refill-result', token: data.token, changed }, '*'),
        () => window.postMessage({ signal: 'clip-dock-refill-result', token: data.token, changed: false }, '*'),
      );
    }
  });
})();
