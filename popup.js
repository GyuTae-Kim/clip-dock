import { localizePage, t } from './i18n.js';
localizePage();

const elements = Object.fromEntries(['site', 'count', 'media-list', 'empty', 'notice', 'rescan', 'downloads', 'media-row',
  'preview', 'preview-image', 'preview-title']
  .map(id => [id, document.getElementById(id)]));
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
let lastRender = '';
let inFlight = false;
let busy = false;
let loadingThumbnails = false;
const thumbnailCache = new Map();
const rows = new Map();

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
    return bottom >= viewport.top - 40 && top <= viewport.bottom + 40 &&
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

function showNotice(text, error = false) {
  elements.notice.textContent = text;
  elements.notice.hidden = !text;
  elements.notice.classList.toggle('error', error);
}

function render(data) {
  const signature = JSON.stringify(data);
  if (lastRender === signature) return;
  lastRender = signature;
  elements.site.textContent = data.site || t('current_tab');
  elements.count.textContent = t('video_count', data.items.length);
  rows.clear();
  const children = data.items.map(item => {
    const row = elements['media-row'].content.firstElementChild.cloneNode(true);
    const stream = item.kind === 'hls' || item.kind === 'dash';
    row.querySelector('.format').textContent = { hls: 'HLS', dash: 'DASH', blob: 'BLOB', file: item.ext.toUpperCase() || t('file') }[item.kind];
    row.querySelector('.media-title').textContent = item.label;
    row.querySelector('.media-title').title = item.label;
    row.querySelector('.media-meta').textContent = [
      stream ? t('combine_segments') : '',
      item.height ? item.width + '×' + item.height : '',
      item.size ? (item.size / 1048576).toFixed(1) + ' MB' : '',
      item.hostname,
    ].filter(Boolean).join(' · ');
    const thumbnail = row.querySelector('.thumbnail');
    const image = thumbnail.querySelector('img');
    const key = (item.documentId || '') + '\n' + item.id;
    const previewRow = { id: item.id, key, thumbnail, image, label: item.label };
    rows.set(item.id, previewRow);
    displayThumbnail(previewRow, thumbnailCache.get(key)?.src);
    image.addEventListener('error', () => {
      if (rows.get(item.id) !== previewRow || !image.hasAttribute('src')) return;
      thumbnailCache.set(key, { src: '', nextRequest: Date.now() + 30_000 });
      displayThumbnail(previewRow, '');
    });
    thumbnail.addEventListener('click', () => {
      if (!image.getAttribute('src')) return;
      elements['preview-title'].textContent = item.label;
      elements['preview-image'].src = image.src;
      elements.preview.showModal();
    });
    const button = row.querySelector('.save');
    button.textContent = stream ? t('combine_and_save') : t('save');
    button.setAttribute('aria-label', t('save_video_label', button.textContent, item.label));
    button.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      button.disabled = true;
      showNotice('');
      try {
        const result = await chrome.runtime.sendMessage({ type: 'download', tabId: tab.id, id: item.id });
        if (!result?.ok) throw new Error(result?.error || t('open_download_failed'));
        showNotice(result.notice || '');
      } catch (error) {
        showNotice(error.message, true);
      } finally {
        busy = false;
        button.disabled = false;
      }
    });
    return row;
  });
  const validKeys = new Set([...rows.values()].map(row => row.key));
  for (const key of thumbnailCache.keys()) {
    if (!validKeys.has(key)) thumbnailCache.delete(key);
  }
  const list = elements['media-list'];
  const scroll = list.scrollTop;
  list.replaceChildren(...children);
  list.scrollTop = scroll;
  elements.empty.hidden = data.items.length > 0 && !data.protected;
  if (!data.supported) {
    elements.empty.textContent = t('open_from_video_tab');
  } else if (data.protected) {
    elements.empty.textContent = t('protected_player');
  } else if (data.sawFragments) {
    elements.empty.textContent = t('segments_detected');
  } else {
    elements.empty.textContent = t('play_to_detect');
  }
}

async function refresh(type) {
  if (!tab || inFlight) return;
  inFlight = true;
  try {
    const data = await chrome.runtime.sendMessage({ type, tabId: tab.id });
    if (!data?.ok) throw new Error(data?.error || t('tab_check_failed'));
    render(data);
    void loadThumbnails();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    inFlight = false;
  }
}

elements.rescan.addEventListener('click', () => {
  showNotice('');
  thumbnailCache.clear();
  void refresh('rescan');
});
elements.downloads.addEventListener('click', () => chrome.tabs.create({ url: 'chrome://downloads/' }));
elements['media-list'].addEventListener('scroll', () => { void loadThumbnails(); }, { passive: true });
elements.preview.addEventListener('close', () => elements['preview-image'].removeAttribute('src'));
await refresh('rescan');
setInterval(() => { if (!busy) void refresh('list'); }, 1200);
