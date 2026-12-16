import { t } from './i18n.js';
async function waitForDownload(id, signal) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      chrome.downloads.onChanged.removeListener(changed);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    }
    function check(state, error) {
      if (state === 'complete') finish();
      else if (state === 'interrupted') finish(new Error(error ? t('interrupted_with_reason', error) : t('interrupted')));
    }
    function changed(delta) {
      if (delta.id === id) check(delta.state?.current, delta.error?.current);
    }
    function cancel() {
      chrome.downloads.onChanged.removeListener(changed);
      chrome.downloads.cancel(id).catch(() => {}).finally(() => finish(signal.reason));
    }
    chrome.downloads.onChanged.addListener(changed);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) {
      cancel();
      return;
    }
    chrome.downloads.search({ id }).then(([item]) => {
      if (!item) finish(new Error(t('chrome_download_missing')));
      else check(item.state, item.error);
    }, finish);
  });
}

export async function automaticDownload(id, filename, signal, write, onDownload) {
  const root = await navigator.storage.getDirectory();
  const name = 'download-' + id + '.mp4';
  await navigator.locks.request(name, { signal }, async () => {
    const handle = await root.getFileHandle(name, { create: Boolean(write) });
    if (write) {
      try {
        await write(handle);
      } catch (error) {
        await root.removeEntry(name).catch(console.warn);
        throw error;
      }
    }
    const url = URL.createObjectURL(await handle.getFile());
    try {
      onDownload();
      signal.throwIfAborted();
      const downloadId = await chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: !write });
      await waitForDownload(downloadId, signal);
    } finally {
      URL.revokeObjectURL(url);
    }
    await root.removeEntry(name).catch(console.warn);
  });
}
