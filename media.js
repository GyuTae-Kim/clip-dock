const formats = new Map([
  ['mp4', 'mp4'], ['m4v', 'mp4'], ['webm', 'webm'], ['mov', 'mov'], ['ogv', 'ogv'],
  ['mkv', 'mkv'], ['avi', 'avi'], ['mpg', 'mpg'], ['mpeg', 'mpg'], ['flv', 'flv'],
]);
const videoTypes = new Map([
  ['video/mp4', 'mp4'], ['video/x-m4v', 'mp4'], ['video/webm', 'webm'], ['video/quicktime', 'mov'],
  ['video/ogg', 'ogv'], ['video/x-matroska', 'mkv'], ['video/x-msvideo', 'avi'],
  ['video/mpeg', 'mpg'], ['video/x-flv', 'flv'],
]);
const hlsTypes = new Set([
  'application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl',
]);
const youtubeHosts = ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'youtubeeducation.com'];

export function httpUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) {
      return null;
    }
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export function isYouTubeUrl(url) {
  if (!url) return false;
  const hostname = url.hostname.replace(/\.$/, '');
  if (youtubeHosts.some(host => hostname === host || hostname.endsWith('.' + host))) return true;
  if (hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com')) {
    return /^(?:youtube(?:[_-]|$)|yt_live_broadcast$)/i.test(url.searchParams.get('source') || '');
  }
  return false;
}

export function mediaInfo(url, contentType = '', source = 'network', size = 0) {
  if (isYouTubeUrl(url)) return null;
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  const path = url.pathname.toLowerCase();
  if (path.endsWith('.m3u8') || hlsTypes.has(mime)) return { kind: 'hls', ext: 'm3u8' };
  if (path.endsWith('.mpd') || mime === 'application/dash+xml') return { kind: 'dash', ext: 'mpd' };

  if (mime && (mime.startsWith('text/') || mime.startsWith('image/') || mime.startsWith('audio/') ||
      mime === 'application/json' || mime === 'application/xml')) return null;
  if (/\.(?:m4s|cmfv|cmfa|ts|m2ts|aac|m4a|vtt)$/.test(path) || mime === 'video/mp2t' ||
      mime === 'video/iso.segment' || mime === 'application/mp4') return null;
  if (source !== 'element' &&
      (/(?:^|[\/_.-])(?:init(?:ialization)?|chunk|frag(?:ment)?|seg(?:ment)?)(?:[\/_.-]|\d|$)/.test(path) ||
       url.searchParams.has('bytestart') || url.searchParams.has('byteend'))) return null;
  const ext = videoTypes.get(mime) || formats.get(path.split('.').pop());
  if (ext) return { kind: 'file', ext };
  if (mime.startsWith('video/') || source === 'element' || (source === 'media' && size > 65536)) {
    return { kind: 'file', ext: '' };
  }
  return null;
}

export function fileName(title, ext) {
  const stem = String(title || 'video').replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').trim();
  const limited = [...stem].slice(0, 65).join('').replace(/^[.\s]+|[.\s]+$/g, '') || 'video';
  const safe = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(limited) ? 'video-' + limited : limited;
  return safe + (ext && !safe.toLowerCase().endsWith('.' + ext) ? '.' + ext : '');
}

export function labelFromUrl(url) {
  const leaf = url.pathname.split('/').filter(Boolean).pop();
  if (!leaf) return url.hostname;
  try {
    return decodeURIComponent(leaf).slice(0, 150);
  } catch {
    return leaf.slice(0, 150);
  }
}
