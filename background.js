import { t } from './i18n.js';
import { fileName, httpUrl, isYouTubeUrl, labelFromUrl, mediaInfo } from './media.js';
import { groupMedia } from './media-groups.js';

const queues = new Map();
const privateContext = chrome.extension.inIncognitoContext;
const scope = privateContext ? 'private-' : '';
const prefix = scope + 'media-tab-';
const jobPrefix = scope + 'latest-job-';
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

async function updateLatestJob(tabId, update) {
  return inQueue(jobPrefix + tabId, async key => {
    const previous = (await chrome.storage.session.get(key))[key];
    const next = update(previous);
    if (next === previous) return;
    if (next) await chrome.storage.session.set({ [key]: next });
    else await chrome.storage.session.remove(key);
  });
}

chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  inTab(tabId, key => chrome.storage.session.remove(key)).catch(reportError);
  updateLatestJob(tabId, () => null).catch(reportError);
});
chrome.tabs.onRemoved.addListener(tabId => {
  inTab(tabId, key => chrome.storage.session.remove(key)).catch(reportError);
  updateLatestJob(tabId, () => null).catch(reportError);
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
    if (state.copyDocuments?.includes(details.documentId)) return;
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
  const automatic = !data.configure;
  await chrome.storage.session.set({ [key]: { title: title.slice(0, 200), ...data, automatic, sourceTabId: tabId } });
  let jobTab;
  try {
    const source = await chrome.tabs.get(tabId);
    if (source.incognito !== privateContext) throw new Error(t('download_wrong_context'));
    jobTab = await chrome.tabs.create({
      url: 'about:blank', windowId: source.windowId, index: source.index + 1, active: !automatic,
    });
    if (jobTab.incognito !== privateContext) throw new Error(t('job_wrong_context'));
    await chrome.storage.session.set({ [scope + 'job-tab-' + jobTab.id]: id });
    if (automatic) await updateLatestJob(tabId, () => ({ id, tabId: jobTab.id, status: 'saving' }));
    await chrome.tabs.update(jobTab.id, { url: chrome.runtime.getURL('job.html#' + id) });
  } catch (error) {
    if (jobTab) await chrome.tabs.remove(jobTab.id).catch(() => {});
    await chrome.storage.session.remove(key);
    if (automatic) await updateLatestJob(tabId, latest => latest?.id === id ? null : latest);
    throw error;
  }
}

async function updateJobStatus(id, job, tabId, { status, detail }) {
  if (!job.automatic || !Number.isInteger(job.sourceTabId)) return {};
  if (!['saving', 'complete', 'failed', 'canceled'].includes(status)) throw new Error(t('request_failed'));
  const safeDetail = status === 'failed' && typeof detail === 'string' ? detail.slice(0, 500) : '';
  const complete = status === 'complete';
  const tab = complete ? await chrome.tabs.get(tabId).catch(() => null) : null;
  const open = tab && (tab.pendingUrl || tab.url) === chrome.runtime.getURL('job.html#' + id);
  await updateLatestJob(job.sourceTabId, latest => latest?.id === id
    ? { ...latest, status, detail: safeDetail, tabId: complete && !(open && tab.active) ? null : latest.tabId } : latest);
  if (open && !tab.active) await chrome.tabs.remove(tabId).catch(() => {});
  return {};
}

async function closePlaybackWindow(id) {
  const key = scope + 'playback-window-' + id;
  const { [key]: helper } = await chrome.storage.session.get(key);
  if (!helper) return;
  await chrome.storage.session.remove(key);
  const tab = await chrome.tabs.get(helper.tabId).catch(() => null);
  if (tab?.incognito === privateContext && tab.windowId === helper.windowId) {
    // Removing the owned tab closes its window if it still contains only that tab.
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function openPlaybackWindow(id, job, jobTabId) {
  const source = job.playback && await chrome.tabs.get(job.playback.tabId).catch(() => null);
  const url = httpUrl(job.url);
  if (!source || source.incognito !== privateContext || !url || isYouTubeUrl(url) ||
      source.url !== job.url) throw new Error(t('open_playback_wrong_context'));
  await closePlaybackWindow(id);
  const helperWindow = await chrome.windows.create({
    url: 'about:blank', type: 'popup', focused: false, incognito: privateContext,
  });
  try {
    if (!Number.isInteger(helperWindow?.id) || helperWindow.incognito !== privateContext) {
      throw new Error(t('playback_tab_wrong_context'));
    }
    const [tab] = helperWindow.tabs?.length ? helperWindow.tabs : await chrome.tabs.query({ windowId: helperWindow.id });
    if (!Number.isInteger(tab?.id) || tab.incognito !== privateContext) throw new Error(t('playback_tab_wrong_context'));
    const name = 'clip-dock-' + crypto.randomUUID();
    const key = scope + 'playback-window-' + id;
    await chrome.storage.session.set({ [key]: { windowId: helperWindow.id, tabId: tab.id, name, url: url.href } });
    await chrome.tabs.get(jobTabId);
    await chrome.tabs.update(tab.id, { muted: true });
    await chrome.tabs.update(tab.id, { url: job.url });
    return { tabId: tab.id, name };
  } catch (error) {
    await chrome.storage.session.remove(scope + 'playback-window-' + id);
    if (Number.isInteger(helperWindow?.id)) await chrome.windows.remove(helperWindow.id).catch(() => {});
    throw error;
  }
}

async function dispatch(message, sender) {
  if (message.type === 'frame-scan' && sender.tab?.id !== undefined) {
    await storeFrame(message, sender);
    return {};
  }
  if (message.type === 'copy-frame' && sender.frameId > 0 && sender.documentId && sender.tab?.incognito === privateContext) {
    await inTab(sender.tab.id, async key => {
      const state = await readState(key);
      state.copyDocuments = [...(state.copyDocuments || []).slice(-23), sender.documentId];
      state.network = state.network.filter(item => item.documentId !== sender.documentId);
      await writeState(key, state);
    });
    return {};
  }
  if (message.type === 'verify-playback-window' && sender.tab?.incognito === privateContext &&
      typeof message.id === 'string' && /^[0-9a-f-]{36}$/.test(message.id)) {
    const key = scope + 'playback-window-' + message.id;
    const { [key]: helper } = await chrome.storage.session.get(key);
    const current = httpUrl(sender.tab.url);
    const expected = helper && httpUrl(helper.url);
    return { owned: helper?.tabId === sender.tab.id && helper.windowId === sender.tab.windowId &&
      helper.name === message.name && current?.origin === expected?.origin && current?.pathname === expected?.pathname };
  }
  if (!sender.url?.startsWith(extensionOrigin)) throw new Error(t('request_failed'));
  if (sender.tab && sender.tab.incognito !== privateContext) throw new Error(t('use_source_context'));
  if (['get-job', 'job-status', 'open-playback-window', 'close-playback-window'].includes(message.type)) {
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
      if ((await chrome.storage.session.get(owner))[owner] !== id) {
        throw new Error(t('download_tab_missing'));
      }
      if (message.type === 'open-playback-window') return openPlaybackWindow(id, job, sender.tab.id);
      if (message.type === 'close-playback-window') {
        await closePlaybackWindow(id);
        return {};
      }
      return updateJobStatus(id, job, sender.tab.id, message);
    });
  }
  const tabId = message.tabId;
  if (!Number.isInteger(tabId)) throw new Error(t('video_tab_missing'));
  const tab = await chrome.tabs.get(tabId);
  if (tab.incognito !== privateContext) throw new Error(t('use_source_context'));
  const page = httpUrl(tab.url);
  const latestKey = jobPrefix + tabId;
  if (message.type === 'view-download-job') {
    const latest = (await chrome.storage.session.get(latestKey))[latestKey];
    const jobTab = Number.isInteger(latest?.tabId) ? await chrome.tabs.get(latest.tabId).catch(() => null) : null;
    const expected = latest && chrome.runtime.getURL('job.html#' + latest.id);
    if (jobTab?.incognito !== privateContext || jobTab.windowId !== tab.windowId ||
        (jobTab.pendingUrl || jobTab.url) !== expected) throw new Error(t('download_tab_missing'));
    await chrome.tabs.update(jobTab.id, { active: true });
    return {};
  }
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
      download: (await chrome.storage.session.get(latestKey))[latestKey],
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
      tabId, target, frameId: item.frameId, url: item.url, video: result.video,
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
    return { background: true };
  }
  if (message.configure === true) {
    await openJob(tabId, title, { url: item.url, kind: item.kind, configure: true });
    return { notice: t('download_options_opened') };
  }
  await openJob(tabId, title, { url: item.url, kind: item.kind });
  return { background: true };
}

chrome.tabs.onRemoved.addListener(async tabId => {
  const tabKey = scope + 'job-tab-' + tabId;
  const id = (await chrome.storage.session.get(tabKey))[tabKey];
  if (!id) return;
  const jobKey = scope + 'job-' + id;
  const job = (await chrome.storage.session.get(jobKey))[jobKey];
  await chrome.storage.session.remove([tabKey, jobKey]);
  if (job?.automatic && Number.isInteger(job.sourceTabId)) {
    await updateLatestJob(job.sourceTabId, latest => {
      if (latest?.id !== id) return latest;
      return latest.status === 'complete' ? { ...latest, tabId: null } : null;
    }).catch(reportError);
  }
  await closePlaybackWindow(id).catch(reportError);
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
