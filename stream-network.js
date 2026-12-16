import { httpUrl } from './media.js';

export function resolveUrl(value, base) {
  const url = httpUrl(value, base);
  if (!url) throw new Error('재생목록에 HTTP(S) 이외의 주소가 있습니다.');
  return url.href;
}

export function makeFetch(signal, onSegment = () => {}) {
  return async (input, init, segment = false) => {
    const address = input instanceof Request ? input.url : String(input);
    resolveUrl(address);
    const response = await fetch(input, {
      ...init,
      credentials: 'include',
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000), ...[init?.signal].filter(Boolean)]),
    });
    if (response.url) resolveUrl(response.url);
    if (segment && response.ok) onSegment(address, new Headers(init?.headers).get('range'));
    return response;
  };
}

export async function manifestText(url, request) {
  const response = await request(url);
  if (!response.ok) throw new Error('재생목록 응답 오류 (HTTP ' + response.status + '). 영상 탭에서 다시 재생해 주세요.');
  if (!response.body) throw new Error('재생목록 응답이 비어 있습니다.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error('재생목록이 4 MiB를 초과합니다.');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { text: text + decoder.decode(), url: response.url || url };
}
