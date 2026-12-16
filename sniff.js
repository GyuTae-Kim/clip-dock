(() => {
  const signal = 'clip-dock-manifest';
  const maxSniff = 1024;
  const maxPlaylistPrefix = 64 * 1024;
  const decoder = new TextDecoder();
  const hlsMime = /^(?:application\/(?:vnd\.apple\.mpegurl|x-mpegurl)|audio\/(?:x-)?mpegurl)(?:;|$)/i;
  const dashMime = /^application\/dash\+xml(?:;|$)/i;

  function kind(mime, start = '') {
    if (hlsMime.test(mime) || /^#EXTM3U(?:[\r\n]|$)/.test(start.trimStart())) return 'hls';
    if (dashMime.test(mime) || /^(?:<\?xml[^>]*\?>\s*)?<MPD[\s>]/.test(start.trimStart())) return 'dash';
    return null;
  }

  function announce(url, format, text = '') {
    if (format && /^https?:\/\//.test(url) && url.length <= 8192) {
      const variants = [];
      const segments = [];
      if (format === 'hls' && text.trimStart().startsWith('#EXTM3U')) {
        let variant = false;
        let segment = false;
        for (const line of text.trimStart().split(/\r?\n/).slice(1)) {
          const value = line.trim();
          if (!value) continue;
          if (value.startsWith('#EXT-X-STREAM-INF:')) variant = true;
          if (value.startsWith('#EXTINF:')) segment = true;
          if (value.startsWith('#') || (!variant && !segment)) continue;
          const list = variant ? variants : segments;
          try {
            const address = new URL(value, url);
            if (['http:', 'https:'].includes(address.protocol) && address.href.length <= 4096 && list.length < 16) {
              list.push(address.href.split('#', 1)[0]);
            }
          } catch { /* The player may use a nonstandard address. */ }
          variant = false;
          segment = false;
        }
      }
      window.postMessage({ signal, url, format, variants, segments }, '*');
    }
  }

  function shouldSniff(url, mime, length) {
    if (!url || /^(?:image\/|audio\/|video\/|text\/html|application\/(?:json|javascript|wasm))/i.test(mime)) return false;
    if (Number(length) > 4 * 1024 * 1024 ||
        /\.(?:ts|m4s|cmfv|cmfa|mp4|m4v|webm|aac|m4a)(?:[?#]|$)/i.test(url)) return false;
    return !mime || /^(?:text\/plain|(?:application|text)\/xml|application\/octet-stream)/i.test(mime);
  }

  const nativeFetch = window.fetch;
  window.fetch = function (...args) {
    const result = Reflect.apply(nativeFetch, this, args);
    result.then(async response => {
      if (!response.ok) return;
      const mime = response.headers.get('content-type') || '';
      const identified = kind(mime);
      if (identified) announce(response.url, identified);
      if (!response.body || identified === 'dash' ||
          (!identified && !shouldSniff(response.url, mime, response.headers.get('content-length')))) return;
      const reader = response.clone().body.getReader();
      try {
        const prefix = new Uint8Array(maxPlaylistPrefix);
        let length = 0;
        let format = identified;
        while (length < prefix.length) {
          const { value, done } = await reader.read();
          if (done) break;
          const part = value.subarray(0, prefix.length - length);
          prefix.set(part, length);
          length += part.length;
          if (!format) format = kind(mime, decoder.decode(prefix.subarray(0, Math.min(length, maxSniff))));
          if (format === 'dash' || (!format && length >= maxSniff)) break;
        }
        // A truncated final line might otherwise link to the wrong URL.
        const text = decoder.decode(prefix.subarray(0, length));
        announce(response.url, format, length === prefix.length ? text.slice(0, text.lastIndexOf('\n') + 1) : text);
      } finally {
        reader.cancel().catch(() => {});
      }
    }).catch(() => {});
    return result;
  };

  const nativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => {
      if (this.status < 200 || this.status >= 300) return;
      const mime = this.getResponseHeader('content-type') || '';
      let format = kind(mime);
      let text = '';
      if (format === 'hls' || (!format && shouldSniff(this.responseURL, mime, this.getResponseHeader('content-length')))) {
        if (!this.responseType || this.responseType === 'text') {
          text = this.responseText.slice(0, maxPlaylistPrefix);
        } else if (this.responseType === 'arraybuffer' && this.response) {
          text = decoder.decode(new Uint8Array(this.response, 0, Math.min(this.response.byteLength, maxPlaylistPrefix)));
        }
        format ||= kind(mime, text.slice(0, maxSniff));
        if (text.length >= maxPlaylistPrefix) text = text.slice(0, text.lastIndexOf('\n') + 1);
      }
      announce(this.responseURL, format, text);
    }, { once: true });
    return Reflect.apply(nativeSend, this, args);
  };
})();
