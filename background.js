import { t } from './i18n.js';
import { fileName, httpUrl, isYouTubeUrl, labelFromUrl, mediaInfo } from './media.js';
import { groupMedia } from './media-groups.js';

const queues = new Map();
const privateContext = chrome.extension.inIncognitoContext;
const scope = privateContext ? 'private-' : '';
const prefix = scope + 'media-tab-';
const extensionOrigin = chrome.runtime.getURL('');
const requestFilter = { urls: ['http://*/*', 'https://*/*'] };

function inQueue(key, task) {
  const current = (queues.get(key) || Promise.resolve()).catch(() => {}).then(() => task(key));
  queues.set(key, current);
  current.finally(() => {
    if (queues.get(key) === current) queues.delete(key);
  }).catch(() => {});
  return current;
}

function inTab(tabId, task) {
  return inQueue(prefix + tabId, task);
}

async function readState(key) {
  return (await chrome.storage.session.get(key))[key] || { network: [], frames: {}, sawFragments: false };
}

function writeState(key, state) {
  return chrome.storage.session.set({ [key]: state });
}

function reportError(error) {
  console.warn('Clip Dock', error.message);
}

chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  inTab(tabId, key => chrome.storage.session.remove(key)).catch(reportError);
});
chrome.tabs.onRemoved.addListener(tabId => {
  inTab(tabId, key => chrome.storage.session.remove(key)).catch(reportError);
});
chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.method !== 'GET' ||
      details.initiator === extensionOrigin.slice(0, -1)) return;
  const url = httpUrl(details.url);
  if (!url || isYouTubeUrl(url) || isYouTubeUrl(httpUrl(details.initiator))) return;
  if (details.statusCode < 200 || details.statusCode >= 300) {
    if (![401, 403, 404, 410].includes(details.statusCode) || !/\.(?:mpd|m3u8)$/i.test(url.pathname)) return;
    inTab(details.tabId, async key => {
      const state = await readState(key);
      if (state.sourceIssue === details.statusCode) return;
      state.sourceIssue = details.statusCode;
      await writeState(key, state);
    }).catch(reportError);
    return;
  }
  const headers = new Map((details.responseHeaders || []).map(header => [header.name.toLowerCase(), header.value]));
  const mime = headers.get('content-type') || '';
  const size = Number(headers.get('content-range')?.split('/').pop() || headers.get('content-length')) || 0;
  const info = mediaInfo(url, mime, details.type === 'media' ? 'media' : 'network', size);
  const fragment = !info && (/\.(?:m4s|cmfv|cmfa|ts|m2ts)$/i.test(url.pathname) ||
    /^(?:video\/iso.segment|video\/mp2t)/i.test(mime));
  if (!info && !fragment) return;
  inTab(details.tabId, async key => {
    const state = await readState(key);
    if (fragment) {
      if (state.sawFragments) return;
      state.sawFragments = true;
    } else {
      const recovered = state.sourceIssue && ['hls', 'dash'].includes(info.kind);
      if (recovered) delete state.sourceIssue;
      const previous = state.network.find(item => item.url === url.href);
      if (!recovered && previous && previous.kind === info.kind && previous.ext === info.ext && previous.size >= size) return;
      state.network = state.network.filter(item => item.url !== url.href);
      state.network.unshift({
        ...info, size, url: url.href, frameId: details.frameId, documentId: details.documentId, source: 'network',
      });
      if (state.network.length > 48) {
        const oldestFile = state.network.findLastIndex(item => item.kind === 'file');
        state.network.splice(oldestFile < 0 ? 48 : oldestFile, 1);
      }
    }
    await writeState(key, state);
  }).catch(reportError);
}, requestFilter, ['responseHeaders']);

async function storeFrame(message, sender) {
  if (isYouTubeUrl(httpUrl(sender.url)) || isYouTubeUrl(httpUrl(sender.tab.url))) return;
  return inTab(sender.tab.id, async key => {
    const state = await readState(key);
    if (!(sender.frameId in state.frames) && Object.keys(state.frames).length >= 20) return;
    const videos = message.videos.slice(0, 24);
    const media = [];
    const playlists = [];
    const pieces = [];
    let linkBytes = 0;
    function links(values) {
      if (!Array.isArray(values)) return [];
      return values.slice(0, 16).flatMap(value => {
        if (typeof value !== 'string' || value.length > 4096 || linkBytes + value.length > 32_768) return [];
        const url = httpUrl(value);
        if (!url || isYouTubeUrl(url)) return [];
        linkBytes += value.length;
        return [url.href];
      });
    }
    for (const video of videos) {
      if (video.protected) continue;
      for (const source of video.sources) {
        const url = httpUrl(source.url);
        const info = url && mediaInfo(url, source.mime, 'element');
        if (info) {
          media.push({ ...info, url: url.href, width: video.width, height: video.height, source: 'element', player: video.player });
        } else if (source.url.startsWith('blob:')) {
          media.push({ kind: 'blob', ext: '', url: source.url, width: video.width, height: video.height, source: 'element', player: video.player });
        }
      }
    }
    const protectedFrame = videos.some(video => video.protected);
    if (!protectedFrame) {
      for (const [value, metadata] of (message.manifests || []).slice(0, 24)) {
        const [kind, variants, segments] = Array.isArray(metadata) ? metadata : [metadata];
        const url = httpUrl(value);
        if (!url || isYouTubeUrl(url) || !['hls', 'dash'].includes(kind)) continue;
        media.push({ kind, ext: kind === 'hls' ? 'm3u8' : 'mpd', url: url.href, source: 'buffer' });
        if (kind === 'hls') playlists.push([url.href, links(variants), links(segments)]);
      }
      for (const [blob, values] of (message.pieces || []).slice(0, 24)) {
        if (media.some(item => item.kind === 'blob' && item.url === blob)) pieces.push([blob, links(values)]);
      }
      for (const value of message.resources.slice(0, 24)) {
        const url = httpUrl(value);
        const info = url && mediaInfo(url);
        if (info) media.push({ ...info, url: url.href, source: 'buffer' });
      }
    }
    const frame = {
      documentId: sender.documentId,
      protected: protectedFrame,
      hasPlayer: Boolean(videos.length),
      media: media.slice(0, 24),
      playlists,
      pieces,
    };
    if (!frame.media.length && !frame.hasPlayer && !state.frames[sender.frameId]) return;
    state.frames[sender.frameId] = frame;
    await writeState(key, state);
  });
}

function candidates(state, title) {
  const items = new Map();
  for (const [frameId, frame] of Object.entries(state.frames)) {
    for (const media of frame.media) {
      if (items.get(media.url)?.source === 'element') continue;
      items.set(media.url, { ...media, frameId: Number(frameId), documentId: frame.documentId });
    }
  }
  for (const media of state.network) {
    const frame = state.frames[media.frameId];
    if (frame?.protected && !frame.media.some(item => item.url === media.url && item.source === 'element')) continue;
    const observed = items.get(media.url);
    items.set(media.url, {
      ...observed, ...media,
      frameId: observed?.frameId ?? media.frameId,
      documentId: observed?.documentId || media.documentId,
      source: observed?.source || media.source,
    });
  }
  const priority = { hls: 0, dash: 0, file: 1, blob: 2 };
  return [...items.values()]
    .filter(item => !isYouTubeUrl(httpUrl(item.url)))
    .sort((a, b) => priority[a.kind] - priority[b.kind] ||
      Number(b.source === 'element') - Number(a.source === 'element'))
    .map(item => {
      const url = httpUrl(item.url);
      const label = url ? labelFromUrl(url) : t('player_video');
      const safeName = item.source === 'element' || ['hls', 'dash'].includes(item.kind) ? title : label;
      return { ...item, label, hostname: url?.hostname || '', filename: fileName(safeName, item.ext) };
    });
}

async function getThumbnails(tabId, items, ids) {
  const requested = new Set(ids.slice(0, 12));
  const frames = new Map();
  for (const item of items) {
    if (!requested.has(item.url) || item.frameId < 0) continue;
    const key = item.documentId || item.frameId;
    if (!frames.has(key)) {
      frames.set(key, {
        target: item.documentId ? { documentId: item.documentId } : { frameId: item.frameId },
        items: [],
      });
    }
    frames.get(key).items.push({ id: item.url, stream: item.kind === 'hls' || item.kind === 'dash' });
  }
  const results = await Promise.allSettled([...frames.values()].map(({ target, items }) =>
    chrome.tabs.sendMessage(tabId, { type: 'thumbnails', items }, target)));
  return results.flatMap(result => result.status === 'fulfilled'
    ? (result.value?.items || []).filter(({ id, src }) => requested.has(id) && typeof src === 'string' &&
      src.length <= 96000 && (httpUrl(src) || /^data:image\/(?:jpeg|png|webp|gif|avif);base64,/i.test(src)))
    : []);
}

function validReplay(tracks) {
  if (!Array.isArray(tracks) || !tracks.length || tracks.length > 2 ||
      tracks.filter(track => /^video\/(?:mp4|webm)$/.test(track?.mime)).length !== 1) return null;
  let count = 0;
  let addressBytes = 0;
  for (const track of tracks) {
    if (!/^(?:video|audio)\/(?:mp4|webm)$/.test(track?.mime) ||
        !Array.isArray(track.segments) || !track.segments.length ||
        (track.expectedDuration != null &&
          (!Number.isFinite(track.expectedDuration) || track.expectedDuration <= 0))) return null;
    for (const segment of track.segments) {
      const url = typeof segment?.url === 'string' ? httpUrl(segment.url) : null;
      if (!url || !Number.isSafeInteger(segment.length) || segment.length <= 0 ||
          (segment.range !== null && (typeof segment.range !== 'string' || !/^\d+-\d+$/.test(segment.range)))) return null;
      if (isYouTubeUrl(url)) throw new Error(t('youtube_unavailable'));
      addressBytes += segment.url.length;
      if (++count > 1500 || addressBytes > 512 * 1024) return null;
    }
  }
  return tracks;
}

async function streamAlternatives(tabId, blob, items) {
  const sameFrame = item => item.frameId === blob.frameId &&
    (!blob.documentId || !item.documentId || item.documentId === blob.documentId);
  const streams = items.filter(item => item.kind === 'hls' || item.kind === 'dash');
  const blobs = items.filter(item => item.kind === 'blob');
  if (blobs.filter(sameFrame).length !== 1) return [];
  let eligible = streams.filter(sameFrame);
  if (!eligible.length && blobs.length === 1) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const ancestors = new Set();
    let frame = frames?.find(frame => frame.frameId === blob.frameId);
    while (frame?.parentFrameId >= 0) {
      ancestors.add(frame.parentFrameId);
      frame = frames.find(candidate => candidate.frameId === frame.parentFrameId);
    }
    eligible = streams.filter(item => ancestors.has(item.frameId));
    if (eligible.length !== 1) return [];
  }
  return eligible.map(({ url, kind }) => ({ url, kind }));
}

async function openJob(tabId, title, data) {
  const id = crypto.randomUUID();
  const key = scope + 'job-' + id;
  await chrome.storage.session.set({ [key]: { title: title.slice(0, 200), ...data, automatic: !data.configure } });
  let jobTab;
  try {
    const source = await chrome.tabs.get(tabId);
    if (source.incognito !== privateContext) throw new Error(t('download_wrong_context'));
    jobTab = await chrome.tabs.create({ url: 'about:blank', windowId: source.windowId, index: source.index + 1 });
    if (jobTab.incognito !== privateContext) throw new Error(t('job_wrong_context'));
    await chrome.storage.session.set({ [scope + 'job-tab-' + jobTab.id]: id });
    await chrome.tabs.update(jobTab.id, { url: chrome.runtime.getURL('job.html#' + id) });
  } catch (error) {
    if (jobTab) await chrome.tabs.remove(jobTab.id).catch(() => {});
    await chrome.storage.session.remove(key);
    throw error;
  }
}

async function closePlaybackCopy(id) {
  const key = scope + 'copy-' + id;
  const copy = (await chrome.storage.session.get(key))[key];
  if (!copy) return;
  await chrome.storage.session.remove(key);
  const tab = await chrome.tabs.get(copy.tabId).catch(() => null);
  if (tab?.incognito !== privateContext) return;
  const expected = new URL(copy.url);
  const actual = httpUrl(tab.pendingUrl || tab.url);
  if (tab.url === 'about:blank' || actual?.origin === expected.origin && actual.pathname === expected.pathname) {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function openPlaybackCopy(id, playback, jobTabId, embedded) {
  await closePlaybackCopy(id);
  const source = await chrome.tabs.get(playback.tabId);
  const owner = await chrome.tabs.get(jobTabId);
  const url = httpUrl(playback.pageUrl);
  if (!url || httpUrl(source.url)?.href !== url.href ||
      source.incognito !== privateContext || owner.incognito !== privateContext) {
    throw new Error(t('open_playback_wrong_context'));
  }
  const frameUrl = embedded && !playback.topFrame ? httpUrl(playback.frameUrl) : null;
  const directFrame = frameUrl?.origin === url.origin;
  const destination = directFrame ? playback.frameUrl : playback.pageUrl;
  const tab = await chrome.tabs.create({ url: 'about:blank', windowId: source.windowId, active: false });
  const key = scope + 'copy-' + id;
  try {
    if (tab.incognito !== privateContext) throw new Error(t('playback_tab_wrong_context'));
    await chrome.storage.session.set({ [key]: { tabId: tab.id, url: destination } });
    await chrome.tabs.get(jobTabId);
    await chrome.tabs.update(tab.id, { muted: true, url: destination });
    return { tabId: tab.id, directFrame };
  } catch (error) {
    await chrome.storage.session.remove(key);
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw error;
  }
}

async function focusPlaybackCopy(id, jobTabId, activate) {
  const key = scope + 'copy-' + id;
  const copy = (await chrome.storage.session.get(key))[key];
  if (!copy) return { activated: false };
  const [tab, owner] = await Promise.all([chrome.tabs.get(copy.tabId), chrome.tabs.get(jobTabId)]);
  if (tab.incognito !== privateContext || owner.incognito !== privateContext || tab.windowId !== owner.windowId) {
    return { activated: false };
  }
  const [selected] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  if (selected?.id !== (activate ? owner.id : tab.id)) return { activated: false };
  await chrome.tabs.update(activate ? tab.id : owner.id, { active: true });
  return { activated: activate };
}

async function dispatch(message, sender) {
  if (message.type === 'frame-scan' && sender.tab?.id !== undefined) {
    await storeFrame(message, sender);
    return {};
  }
  if (!sender.url?.startsWith(extensionOrigin)) throw new Error(t('request_failed'));
  if (sender.tab && sender.tab.incognito !== privateContext) throw new Error(t('use_source_context'));
  if (['get-job', 'open-copy', 'focus-copy', 'close-copy'].includes(message.type)) {
    const id = message.id;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
      throw new Error(t('reopen_from_video_tab'));
    }
    const key = scope + 'job-' + id;
    return inQueue(key, async () => {
      const job = (await chrome.storage.session.get(key))[key];
      if (!job) throw new Error(t('reopen_from_video_tab'));
      if (message.type === 'get-job') {
        const autoStart = Boolean(job.automatic && !job.started);
        if (autoStart) await chrome.storage.session.set({ [key]: { ...job, started: true } });
        return { ...job, autoStart };
      }
      const owner = scope + 'job-tab-' + sender.tab?.id;
      if ((await chrome.storage.session.get(owner))[owner] !== id || !job.playback) {
        throw new Error(t('download_tab_missing'));
      }
      if (message.type === 'open-copy') return openPlaybackCopy(id, job.playback, sender.tab.id, message.embedded === true);
      if (message.type === 'focus-copy') return focusPlaybackCopy(id, sender.tab.id, message.activate === true);
      await closePlaybackCopy(id);
      return {};
    });
  }
  const tabId = message.tabId;
  if (!Number.isInteger(tabId)) throw new Error(t('video_tab_missing'));
  const tab = await chrome.tabs.get(tabId);
  if (tab.incognito !== privateContext) throw new Error(t('use_source_context'));
  const page = httpUrl(tab.url);
  if (isYouTubeUrl(page)) {
    if (message.type === 'list' || message.type === 'rescan') {
      return { site: page.hostname, supported: false, youtube: true, items: [] };
    }
    if (message.type === 'thumbnails') return { previews: [] };
    throw new Error(t('youtube_unavailable'));
  }
  if (message.type === 'rescan') {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    await Promise.allSettled((frames || []).map(({ frameId }) =>
      chrome.tabs.sendMessage(tabId, { type: 'rescan' }, { frameId })));
  }
  const state = await inTab(tabId, readState);
  const supported = Boolean(page);
  const title = tab.title || '';
  const items = supported ? candidates(state, title) : [];
  if (message.type === 'thumbnails') {
    return { previews: await getThumbnails(tabId, items, message.ids) };
  }
  if (message.type === 'list' || message.type === 'rescan') {
    const frames = Object.values(state.frames);
    return {
      title,
      site: page?.hostname || '',
      supported,
      sawFragments: state.sawFragments,
      protected: frames.some(frame => frame.protected),
      hasPlayer: frames.some(frame => frame.hasPlayer),
      sourceIssue: state.sourceIssue,
      items: groupMedia(items, state.frames).map(({ url, label, hostname, kind, ext, width, height, size, documentId, group, filename }) =>
        ({ id: url, label, hostname, kind, ext, width, height, size, documentId, group, filename })),
    };
  }
  const item = items.find(candidate => candidate.url === message.id);
  if (message.type !== 'download' || !item) throw new Error(t('video_missing'));
  if (item.kind === 'file') {
    const filename = item.ext && typeof message.filename === 'string' && message.filename.trim()
      ? fileName(message.filename, item.ext) : item.filename;
    await chrome.downloads.download({
      url: item.url,
      ...(item.ext ? { filename } : {}),
      conflictAction: 'uniquify',
    });
    return { notice: t('added_download') };
  }
  if (item.kind === 'blob') {
    const target = item.documentId ? { documentId: item.documentId } : { frameId: item.frameId };
    const result = await chrome.tabs.sendMessage(tabId, { type: 'save-blob', url: item.url, filename: fileName(title) }, target);
    if (!result?.ok) throw new Error(result?.error || t('player_file_failed'));
    if (!result.stream) return { notice: t('added_download') };

    const current = await inTab(tabId, readState);
    const alternatives = await streamAlternatives(tabId, item, candidates(current, title));
    const tracks = validReplay(result.tracks);
    const playback = result.buffered ? {
      tabId, target, url: item.url, pageUrl: tab.url, frameUrl: result.frameUrl, video: result.video, topFrame: item.frameId === 0,
    } : null;
    if (!alternatives.length && !tracks && !playback) {
      const details = {
        pending: ['BUFFER', t('some_segments')],
        untracked: ['ORIGIN', t('missing_segment_urls')],
        source: ['SOURCE', t('missing_stream_url')],
      };
      const [code, message] = details[result.reason] || ['PLAN', t('missing_full_segments')];
      const version = chrome.runtime.getManifest().version.replaceAll('.', '');
      const frame = item.frameId === 0 ? 'T' : 'I';
      throw new Error(t('diagnostic_message', message, 'CD-' + version + '-' + code + '-' + frame + Number(current.sawFragments)));
    }
    await openJob(tabId, title, { url: tab.url, kind: 'blob', alternatives, tracks, playback });
    return { notice: t('collecting_segments') };
  }
  if (message.configure === true) {
    await openJob(tabId, title, { url: item.url, kind: item.kind, configure: true });
    return { notice: t('download_options_opened') };
  }
  await openJob(tabId, title, { url: item.url, kind: item.kind });
  return { notice: t('collecting_segments') };
}

chrome.tabs.onRemoved.addListener(async tabId => {
  const tabKey = scope + 'job-tab-' + tabId;
  const id = (await chrome.storage.session.get(tabKey))[tabKey];
  if (!id) return;
  await chrome.storage.session.remove([tabKey, scope + 'job-' + id]);
  await closePlaybackCopy(id);
  const root = await navigator.storage.getDirectory();
  const temporaryFiles = [
    ['buffer-parts-' + id, true], ['tracks-' + id, true], ['download-' + id + '.mp4', false],
    ['network-parts-' + id, true],
  ];
  await Promise.all(temporaryFiles.map(([name, recursive]) => navigator.locks.request(name, async () => {
    await root.removeEntry(name, { recursive }).catch(error => {
      if (error.name !== 'NotFoundError') reportError(error);
    });
  })));
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  dispatch(message, sender).then(
    result => respond({ ok: true, ...result }),
    error => respond({ ok: false, error: error.message }),
  );
  return true;
});
