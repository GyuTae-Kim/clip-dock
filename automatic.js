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
      else if (state === 'interrupted') finish(new Error('Chrome 다운로드가 중단되었습니다' + (error ? ' (' + error + ').' : '.')));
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
      if (!item) finish(new Error('Chrome 다운로드 내역을 찾을 수 없습니다.'));
      else check(item.state, item.error);
    }, finish);
  });
}

export async function automaticDownload(id, filename, signal, write, onDownload) {
  const root = await navigator.storage.getDirectory();
  const name = 'download-' + id + '.mp4';
  await navigator.locks.request(name, { signal }, async () => {
    const handle = await root.getFileHandle(name, { create: true });
    try {
      await write(handle);
      signal.throwIfAborted();
      const url = URL.createObjectURL(await handle.getFile());
      try {
        onDownload();
        const downloadId = await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
        await waitForDownload(downloadId, signal);
      } finally {
        URL.revokeObjectURL(url);
      }
    } finally {
      await root.removeEntry(name).catch(console.warn);
    }
  });
}
