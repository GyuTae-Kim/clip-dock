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
  thumbnail.setAttribute('aria-label', label + (src ? ' 썸네일 확대' : ' 썸네일 없음'));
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
  elements.site.textContent = data.site || '현재 탭';
  elements.count.textContent = data.items.length + '개';
  rows.clear();
  const children = data.items.map(item => {
    const row = elements['media-row'].content.firstElementChild.cloneNode(true);
    const stream = item.kind === 'hls' || item.kind === 'dash';
    row.querySelector('.format').textContent = { hls: 'HLS', dash: 'DASH', blob: 'BLOB', file: item.ext.toUpperCase() || '파일' }[item.kind];
    row.querySelector('.media-title').textContent = item.label;
    row.querySelector('.media-title').title = item.label;
    row.querySelector('.media-meta').textContent = [
      stream ? '조각 합치기' : '',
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
    button.textContent = stream ? '합쳐서 저장' : '저장';
    button.setAttribute('aria-label', item.label + ' ' + button.textContent);
    button.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      button.disabled = true;
      showNotice('');
      try {
        const result = await chrome.runtime.sendMessage({ type: 'download', tabId: tab.id, id: item.id });
        if (!result?.ok) throw new Error(result?.error || '다운로드를 열 수 없습니다.');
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
    elements.empty.textContent = '동영상이 열린 웹사이트 탭에서 실행해 주세요.';
  } else if (data.protected) {
    elements.empty.textContent = '보호된 플레이어가 감지되었습니다.';
  } else if (data.sawFragments) {
    elements.empty.textContent = '동영상 조각을 찾았습니다. 재생목록도 찾을 수 있도록 페이지를 새로고침한 뒤 영상을 재생해 주세요.';
  } else {
    elements.empty.textContent = '영상을 재생해 주세요. 플레이어가 조각을 요청하면 여기에 표시됩니다.';
  }
}

async function refresh(type) {
  if (!tab || inFlight) return;
  inFlight = true;
  try {
    const data = await chrome.runtime.sendMessage({ type, tabId: tab.id });
    if (!data?.ok) throw new Error(data?.error || '현재 탭을 확인할 수 없습니다.');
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
