import { BufferSource, CustomPathedSource, HLS_FORMATS, Input, UrlSource } from './vendor/mediabunny.min.mjs';
import { manifestText, resolveUrl } from './stream-network.js';

function preparePlaylist(text, base, playlists) {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim());
  if (lines[0] !== '#EXTM3U') throw new Error('올바른 HLS 재생목록을 받지 못했습니다.');
  if (lines.some(line => /^#EXT-X-SESSION-KEY:/.test(line) ||
      (/^#EXT-X-KEY:/.test(line) && !/(?:^#EXT-X-KEY:|,)\s*METHOD=NONE(?:\s*,|\s*$)/.test(line)))) {
    throw new Error('암호화된 HLS 스트림은 지원하지 않습니다.');
  }
  if (lines.some(line => /^#EXT-X-(?:GAP|SKIP|I-FRAMES-ONLY)(?::|$)/.test(line))) {
    throw new Error('누락된 조각이 있거나 미리보기 전용인 HLS 스트림입니다.');
  }
  const master = lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'));
  if (!master && !lines.includes('#EXT-X-ENDLIST')) {
    throw new Error('실시간 HLS입니다. 모든 조각이 확정된 다시보기 영상에서 저장할 수 있습니다.');
  }
  let variantNext = false;
  const rewritten = [];
  for (let line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      variantNext = true;
    } else if (line.startsWith('#EXT-X-MEDIA:') || line.startsWith('#EXT-X-MAP:')) {
      const rendition = line.startsWith('#EXT-X-MEDIA:');
      if (rendition && /(?:^#EXT-X-MEDIA:|,)TYPE=(?:SUBTITLES|CLOSED-CAPTIONS)(?:,|$)/.test(line)) continue;
      line = line.replace(/([:,]\s*)URI="([^"]+)"/, (_, prefix, uri) => {
        const address = resolveUrl(uri, base);
        if (rendition) playlists.add(address);
        return prefix + 'URI="' + address + '"';
      });
    } else if (line && !line.startsWith('#')) {
      line = resolveUrl(line, base);
      if (variantNext) playlists.add(line);
      variantNext = false;
    }
    rewritten.push(line);
  }
  return new TextEncoder().encode(rewritten.join('\n') + '\n');
}

export async function describeHls(url, request) {
  const loaded = await manifestText(url, request);
  const children = new Set();
  preparePlaylist(loaded.text, loaded.url, children);
  children.delete(url);
  children.delete(loaded.url);
  return { loaded, children };
}

export function openHls(url, request, loaded) {
  const playlists = new Set([url]);
  const loadedPlaylists = new Map();
  return new Input({
    formats: HLS_FORMATS,
    source: new CustomPathedSource(url, async ({ path }) => {
      if (playlists.has(path)) {
        if (!loadedPlaylists.has(path)) {
          const source = path === url && loaded ? Promise.resolve(loaded) : manifestText(path, request);
          loadedPlaylists.set(path, source.then(({ url: base, text }) => preparePlaylist(text, base, playlists)));
        }
        return new BufferSource(await loadedPlaylists.get(path));
      }
      const segmentUrl = resolveUrl(path);
      return new UrlSource(segmentUrl, {
        fetchFn: (input, init) => request(input, init, true),
        getRetryDelay: (attempts, error) => error?.name === 'AbortError' || attempts >= 2 ? null : 0.5 * attempts,
        maxCacheSize: 8 * 1024 * 1024,
      });
    }),
  });
}
