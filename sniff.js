(() => {
  const signal = 'clip-dock-manifest';
  const maxSniff = 1024;
  const decoder = new TextDecoder();
  const hlsMime = /^(?:application\/(?:vnd\.apple\.mpegurl|x-mpegurl)|audio\/(?:x-)?mpegurl)(?:;|$)/i;
  const dashMime = /^application\/dash\+xml(?:;|$)/i;

  function kind(mime, start = '') {
    if (hlsMime.test(mime) || /^#EXTM3U(?:[\r\n]|$)/.test(start.trimStart())) return 'hls';
    if (dashMime.test(mime) || /^(?:<\?xml[^>]*\?>\s*)?<MPD[\s>]/.test(start.trimStart())) return 'dash';
    return null;
  }

  function announce(url, format) {
    if (format && /^https?:\/\//.test(url) && url.length <= 8192) {
      window.postMessage({ signal, url, format }, '*');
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
      if (identified) {
        announce(response.url, identified);
        return;
      }
      if (!response.body || !shouldSniff(response.url, mime, response.headers.get('content-length'))) return;
      const reader = response.clone().body.getReader();
      try {
        const { value } = await reader.read();
        if (value) announce(response.url, kind(mime, decoder.decode(value.subarray(0, maxSniff))));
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
      if (!format && shouldSniff(this.responseURL, mime, this.getResponseHeader('content-length'))) {
        if (!this.responseType || this.responseType === 'text') {
          format = kind(mime, this.responseText.slice(0, maxSniff));
        } else if (this.responseType === 'arraybuffer' && this.response) {
          format = kind(mime, decoder.decode(new Uint8Array(this.response, 0, Math.min(this.response.byteLength, maxSniff))));
        }
      }
      announce(this.responseURL, format);
    }, { once: true });
    return Reflect.apply(nativeSend, this, args);
  };
})();
