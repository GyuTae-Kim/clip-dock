import { localizePage, t } from './i18n.js';
localizePage();
if (document.documentElement.lang === 'ko') {
  document.getElementById('help-link').href = 'https://gyutae-kim.github.io/clip-dock/#help';
  document.getElementById('privacy-link').href = 'https://gyutae-kim.github.io/clip-dock/privacy.html';
}

const elements = Object.fromEntries(['site', 'count', 'media-list', 'empty', 'notice', 'protected', 'search',
  'download-status', 'download-status-text', 'view-download-job',
  'rescan', 'downloads', 'diagnostics', 'media-row', 'preview', 'preview-image', 'preview-title',
  'file-options', 'file-options-form', 'file-name', 'close-file-options']
  .map(id => [id, document.getElementById(id)]));
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
const list = elements['media-list'];
const sizeFormat = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 1 });
let lastRender = '';
let data;
let refreshTask;
let scanning = false;
let pendingDownload;
let loadingThumbnails = false;
const thumbnailCache = new Map();
const rows = new Map();
const expandedGroups = new Set();
let detectionCode;
let configuringFile;

function displayThumbnail(row, src) {
  const { thumbnail, image, label } = row;
  if (src && image.getAttribute('src') !== src) image.src = src;
  if (!src) image.removeAttribute('src');
  image.hidden = !src;
  thumbnail.disabled = !src;
  thumbnail.setAttribute('aria-label', src ? t('enlarge_thumbnail', label) : t('no_thumbnail', label));
}

async function loadThumbnails() {
  if (!tab || loadingThumbnails || elements.preview.open) return;
  const viewport = elements['media-list'].getBoundingClientRect();
  const now = Date.now();
  const visible = [...rows.values()].filter(row => {
    const { top, bottom } = row.thumbnail.getBoundingClientRect();
    return !row.element.hidden && bottom >= viewport.top - 40 && top <= viewport.bottom + 40 &&
      (thumbnailCache.get(row.key)?.nextRequest || 0) <= now;
  }).slice(0, 12);
  if (!visible.length) return;
  loadingThumbnails = true;
  try {
    const result = await chrome.runtime.sendMessage({
      type: 'thumbnails', tabId: tab.id, ids: visible.map(row => row.id),
    });
    const found = new Map((result?.previews || []).map(({ id, src }) => [id, src]));
    for (const { id, key } of visible) {
      const current = rows.get(id);
      if (current?.key !== key) continue;
      const src = found.get(id) || '';
      thumbnailCache.set(key, { src, nextRequest: Date.now() + (src ? 30_000 : 3000) });
      displayThumbnail(current, src);
    }
  } catch {
    // Keep the media list usable as the tab or the extension reloads.
  } finally {
    loadingThumbnails = false;
  }
}

function showNotice(text, tone = '') {
  elements.notice.textContent = text;
  elements.notice.hidden = !text;
  elements.notice.dataset.tone = tone;
}

function showDownload(download) {
  const panel = elements['download-status'];
  panel.hidden = !download;
  if (!download) return;
  const { status, detail, tabId } = download;
  const text = status === 'complete' ? t('save_complete') : status === 'failed' ? detail || t('save_failed') :
    status === 'canceled' ? t('save_canceled') : t('collecting_segments');
  if (elements['download-status-text'].textContent !== text) elements['download-status-text'].textContent = text;
  panel.dataset.tone = status === 'failed' ? 'error' : '';
  elements['view-download-job'].hidden = !Number.isInteger(tabId);
}

function updateSaveButton(row) {
  row.save.setAttribute('aria-disabled', String(Boolean(pendingDownload)));
  row.options.setAttribute('aria-disabled', String(Boolean(pendingDownload)));
  row.save.toggleAttribute('data-pending', pendingDownload === row);
}

async function startDownload(row, options = {}) {
  if (pendingDownload) return;
  pendingDownload = row;
  rows.forEach(updateSaveButton);
  showNotice(t('starting_download'), 'busy');
  try {
    const result = await chrome.runtime.sendMessage({ type: 'download', tabId: tab.id, id: row.id, ...options });
    if (!result?.ok) throw new Error(result?.error || t('open_download_failed'));
    if (result.background) {
      showNotice('');
      await refresh('list');
    } else {
      showNotice(result.notice || t('download_tab_opened'), 'success');
    }
  } catch (error) {
    showNotice(error.message, 'error');
  } finally {
    pendingDownload = null;
    rows.forEach(updateSaveButton);
  }
}

function createRow(id, key) {
  const element = elements['media-row'].content.firstElementChild.cloneNode(true);
  const thumbnail = element.querySelector('.thumbnail');
  const image = thumbnail.querySelector('img');
  const row = { id, key, element, thumbnail, image, save: element.querySelector('.save') };
  row.options = element.querySelector('.save-options');
  row.options.textContent = t('save_options');
  row.options.addEventListener('click', () => {
    if (pendingDownload) return;
    if (row.stream) {
      void startDownload(row, { configure: true });
      return;
    }
    configuringFile = row;
    elements['file-name'].value = row.filename || row.label;
    elements['file-options'].showModal();
    elements['file-name'].select();
  });
  row.related = element.querySelector('.related');
  row.related.addEventListener('click', () => {
    if (expandedGroups.has(row.group)) expandedGroups.delete(row.group);
    else expandedGroups.add(row.group);
    filterRows();
    void loadThumbnails();
  });
  image.addEventListener('error', () => {
    if (rows.get(id) !== row || !image.hasAttribute('src')) return;
    thumbnailCache.set(key, { src: '', nextRequest: Date.now() + 30_000 });
    displayThumbnail(row, '');
  });
  thumbnail.addEventListener('click', () => {
    if (!image.getAttribute('src')) return;
    elements['preview-title'].textContent = row.label;
    elements['preview-image'].src = image.src;
    elements.preview.showModal();
  });
  row.save.addEventListener('click', () => { void startDownload(row); });
  return row;
}

function updateRow(row, item) {
  const format = { hls: 'HLS', dash: 'DASH', blob: 'BLOB' }[item.kind] || item.ext?.toUpperCase() || t('file');
  const stream = item.kind === 'hls' || item.kind === 'dash';
  const size = item.size && (item.size < 1048576 ? sizeFormat.format(item.size / 1024) + ' KB' :
    sizeFormat.format(item.size / 1048576) + ' MB');
  row.label = item.label || t('video');
  row.stream = stream;
  row.filename = item.filename;
  row.group = item.group || item.id;
  row.searchText = [row.label, item.hostname, format].join(' ').normalize('NFKC').toLowerCase();
  row.element.querySelector('.format').textContent = format;
  const title = row.element.querySelector('.media-title');
  title.textContent = title.title = row.label;
  const meta = row.element.querySelector('.media-meta');
  meta.textContent = [item.height && (item.width ? item.width + '×' + item.height : item.height + 'p'), size]
    .filter(Boolean).join(' · ');
  const source = row.element.querySelector('.media-source');
  source.textContent = source.title = item.hostname || '';
  row.save.textContent = stream ? t('combine_and_save') : t('save');
  row.save.setAttribute('aria-label', t('save_video_label', row.save.textContent, row.label));
  row.options.hidden = !stream && !(item.kind === 'file' && item.ext);
  row.options.setAttribute('aria-label', t('save_video_label', t('save_options'), row.label));
  displayThumbnail(row, thumbnailCache.get(row.key)?.src ?? row.image.getAttribute('src'));
  updateSaveButton(row);
}

function filterRows() {
  if (!data) return;
  const terms = elements.search.value.trim().normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
  elements.search.hidden = rows.size < 4 && !elements.search.value && document.activeElement !== elements.search;
  const groups = new Map();
  for (const { id } of data.items) {
    const row = rows.get(id);
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }
  let visible = 0;
  for (const [group, entries] of groups) {
    const matches = entries.filter(row => terms.every(term => row.searchText.includes(term)));
    const expanded = expandedGroups.has(group);
    if (matches.length) visible++;
    for (const [index, row] of entries.entries()) {
      row.element.hidden = !matches.length || (index > 0 && (terms.length ? !matches.includes(row) : !expanded));
      row.element.toggleAttribute('data-alternative', index > 0);
      row.related.hidden = index > 0 || entries.length < 2 || Boolean(terms.length);
      if (!row.related.hidden) {
        row.related.setAttribute('aria-expanded', String(expanded));
        row.related.textContent = t(expanded ? 'hide_related_sources' : 'show_related_sources', entries.length - 1);
      }
    }
  }
  const count = t('video_count', visible);
  if (elements.count.textContent !== count) elements.count.textContent = count;
  elements.protected.hidden = !data.protected || !rows.size;
  elements.empty.hidden = visible > 0;
  detectionCode = undefined;
  elements.diagnostics.hidden = true;
  if (visible) return;
  const [message, code] = rows.size ? ['no_matching_videos'] :
    data.youtube ? ['youtube_unavailable'] :
    !data.supported ? ['open_from_video_tab'] :
    data.protected ? ['protected_player', 'PROTECTED'] :
    [401, 403].includes(data.sourceIssue) ? ['stream_request_denied', 'HTTP-' + data.sourceIssue] :
    [404, 410].includes(data.sourceIssue) ? ['stream_request_missing', 'HTTP-' + data.sourceIssue] :
    data.sawFragments ? ['segments_detected', 'FRAGMENTS'] :
    data.hasPlayer ? ['player_without_source', 'PLAYER'] : ['play_to_detect', 'WAIT'];
  if (code) {
    detectionCode = 'CD-DETECT-' + code;
    elements.diagnostics.hidden = false;
  }
  const description = t(message);
  if (elements.empty.textContent !== description) elements.empty.textContent = description;
}

function render(next) {
  const signature = JSON.stringify(next);
  if (lastRender === signature) return;
  lastRender = signature;
  data = next;
  showDownload(next.download);
  elements.site.textContent = next.site || t('current_tab');
  elements.site.title = elements.site.textContent;
  elements.rescan.disabled = next.youtube === true;
  const active = document.activeElement;
  const focusedRow = list.contains(active);
  const scroll = list.scrollTop;
  const keys = new Map(next.items.map(item => [item.id, (item.documentId || '') + '\n' + item.id]));
  const groups = new Set(next.items.map(item => item.group || item.id));
  for (const group of expandedGroups) if (!groups.has(group)) expandedGroups.delete(group);
  for (const [id, row] of rows) {
    if (keys.get(id) === row.key) continue;
    row.element.remove();
    rows.delete(id);
  }
  for (const [index, item] of next.items.entries()) {
    const row = rows.get(item.id) || createRow(item.id, keys.get(item.id));
    rows.set(item.id, row);
    const itemSignature = JSON.stringify(item);
    if (row.itemSignature !== itemSignature) {
      row.itemSignature = itemSignature;
      updateRow(row, item);
    }
    const atIndex = list.children[index] || null;
    if (atIndex !== row.element) list.insertBefore(row.element, atIndex);
  }
  const validKeys = new Set([...rows.values()].map(row => row.key));
  for (const key of thumbnailCache.keys()) {
    if (!validKeys.has(key)) thumbnailCache.delete(key);
  }
  filterRows();
  list.scrollTop = scroll;
  if (focusedRow && document.activeElement !== active) {
    const target = active.isConnected && !active.closest('[hidden]') ? active :
      elements.search.hidden ? elements.rescan : elements.search;
    target.focus({ preventScroll: true });
  }
}

function refresh(type) {
  if (refreshTask) return refreshTask;
  refreshTask = chrome.runtime.sendMessage({ type, tabId: tab.id }).then(result => {
    if (!result?.ok) throw new Error(result?.error || t('tab_check_failed'));
    if (elements.notice.dataset.tone === 'scan-error') showNotice('');
    render(result);
    void loadThumbnails();
  }).catch(error => {
    if (pendingDownload || (type === 'list' && data)) return;
    if (!data) elements.empty.hidden = true;
    showNotice(error.message, 'scan-error');
  }).finally(() => { refreshTask = null; });
  return refreshTask;
}

async function scan() {
  if (scanning) return;
  scanning = true;
  elements.rescan.setAttribute('aria-disabled', 'true');
  elements.rescan.setAttribute('title', t('finding_videos'));
  try {
    await refreshTask;
    thumbnailCache.clear();
    await refresh('rescan');
  } finally {
    scanning = false;
    elements.rescan.removeAttribute('aria-disabled');
    elements.rescan.removeAttribute('title');
  }
}

elements.rescan.addEventListener('click', () => { if (tab) void scan(); });
elements.diagnostics.addEventListener('click', async () => {
  if (!detectionCode) return;
  try {
    await navigator.clipboard.writeText(detectionCode);
    showNotice(t('detection_diagnostics_copied'), 'success');
  } catch {
    showNotice(detectionCode);
  }
});
elements.search.addEventListener('input', () => {
  filterRows();
  void loadThumbnails();
});
elements.downloads.addEventListener('click', () => chrome.tabs.create({ url: 'chrome://downloads/' }));
elements['view-download-job'].addEventListener('click', async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: 'view-download-job', tabId: tab.id });
    if (!result?.ok) throw new Error(result?.error || t('download_tab_missing'));
  } catch (error) {
    showNotice(error.message, 'error');
    void refresh('list');
  }
});
elements['file-options-form'].addEventListener('submit', event => {
  event.preventDefault();
  const row = configuringFile;
  const filename = elements['file-name'].value;
  elements['file-options'].close();
  if (row && rows.get(row.id) === row) void startDownload(row, { filename });
});
elements['close-file-options'].addEventListener('click', () => elements['file-options'].close());
elements['file-options'].addEventListener('close', () => { configuringFile = undefined; });
list.addEventListener('scroll', () => { void loadThumbnails(); }, { passive: true });
elements.preview.addEventListener('close', () => elements['preview-image'].removeAttribute('src'));
if (tab) {
  await scan();
  setInterval(() => { if (!pendingDownload && !scanning) void refresh('list'); }, 1200);
} else {
  elements.rescan.disabled = true;
  render({ items: [], supported: false });
}
