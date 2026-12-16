import { BlobSource, Input, MATROSKA, MP4 } from './vendor/mediabunny.min.mjs';
import { manifestText, resolveUrl } from './stream-network.js';

const MAX_SEGMENTS = 250_000;
const unsupportedAddressing = '이 DASH 트랙의 조각 주소 형식을 지원하지 않습니다.';

const children = (node, name) => Array.from(node?.children || []).filter(child => child.localName === name);
const child = (node, name) => children(node, name)[0];
const attr = (node, name) => node?.getAttribute(name);

function isoSeconds(value) {
  if (!value) return NaN;
  const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match) return NaN;
  return match.slice(1).reduce((total, amount, i) => total + (Number(amount) || 0) * [86400, 3600, 60, 1][i], 0);
}

function number(value, fallback, min = 0) {
  if (value == null) return fallback;
  const parsed = Number(value);
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error('DASH 재생목록에 유효하지 않은 조각 번호가 있습니다.');
  }
  return parsed;
}

function byteRange(value) {
  if (!value) return null;
  const match = /^(\d+)-(\d+)$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) < Number(match[1])) {
    throw new Error('DASH 재생목록의 바이트 범위가 올바르지 않습니다.');
  }
  return value;
}

function address(template, values, base) {
  const path = template.replace(/\$\$|\$([A-Za-z]+)(%0?(\d+)d)?\$/g, (match, key, format, pad) => {
    if (match === '$$') return '$';
    if (values[key] === undefined || Number(pad) > 32) throw new Error(unsupportedAddressing);
    return String(values[key]).padStart(format ? Number(pad) : 0, '0');
  });
  return resolveUrl(path, base);
}

function templatePlan(nodes, base, representation, periodDuration) {
  const attrs = new Map(nodes.flatMap(node => [...node.attributes].map(attribute => [attribute.name, attribute.value])));
  const media = attrs.get('media');
  if (!media) throw new Error(unsupportedAddressing);
  const timescale = number(attrs.get('timescale'), 1, 1);
  const offset = number(attrs.get('presentationTimeOffset'), 0);
  const first = number(attrs.get('startNumber'), 1);
  const last = number(attrs.get('endNumber'), Infinity, first);
  const values = { RepresentationID: attr(representation, 'id') ?? undefined, Bandwidth: attr(representation, 'bandwidth') ?? undefined };
  const segments = [];
  const init = attrs.get('initialization');
  if (init) segments.push({ url: address(init, values, base), range: null });
  let index = first;
  function add(time) {
    if (index > last) return;
    if (segments.length >= MAX_SEGMENTS || !Number.isSafeInteger(time) || !Number.isSafeInteger(index)) {
      throw new Error('DASH 재생목록의 조각 범위가 너무 큽니다.');
    }
    segments.push({ url: address(media, { ...values, Time: time, Number: index }, base), range: null });
    index++;
  }
  const timeline = nodes.map(node => child(node, 'SegmentTimeline')).findLast(Boolean);
  if (timeline) {
    const entries = children(timeline, 'S');
    let time = 0;
    for (const [i, entry] of entries.entries()) {
      time = number(attr(entry, 't'), time);
      const duration = number(attr(entry, 'd'), 0, 1);
      if (!duration) throw new Error(unsupportedAddressing);
      const repeat = number(attr(entry, 'r'), 0, -1);
      const following = number(attr(entries[i + 1], 't'), offset + periodDuration * timescale);
      const count = repeat < 0 ? Math.min(last - index + 1, Math.ceil((following - time) / duration)) : repeat + 1;
      if (!Number.isFinite(count) || count <= 0 || count > MAX_SEGMENTS) throw new Error(unsupportedAddressing);
      for (let repeatIndex = 0; repeatIndex < count && index <= last; repeatIndex++) add(time + repeatIndex * duration);
      time += count * duration;
      if (index > last) break;
    }
  } else {
    const duration = number(attrs.get('duration'), 0, 1);
    if (!duration) throw new Error(unsupportedAddressing);
    const estimated = Math.ceil(periodDuration * timescale / duration);
    const count = Number.isFinite(estimated) ? Math.min(estimated, last - first + 1) : last - first + 1;
    if (!Number.isFinite(count) || count <= 0 || count > MAX_SEGMENTS) throw new Error(unsupportedAddressing);
    for (let i = 0; i < count; i++) add(i * duration);
  }
  if (segments.length <= Number(Boolean(init))) throw new Error('DASH 재생목록에 다운로드할 조각이 없습니다.');
  return { segments, offset: offset / timescale };
}

function listPlan(nodes, base) {
  const init = nodes.map(node => child(node, 'Initialization')).findLast(Boolean);
  const urls = nodes.map(node => children(node, 'SegmentURL')).findLast(list => list.length);
  if (!urls?.length || urls.length > MAX_SEGMENTS) throw new Error(unsupportedAddressing);
  const segments = urls.map(node => ({
    url: resolveUrl(attr(node, 'media') || base, base),
    range: byteRange(attr(node, 'mediaRange')),
  }));
  if (init) segments.unshift({ url: resolveUrl(attr(init, 'sourceURL') || base, base), range: byteRange(attr(init, 'range')) });
  return { segments, offset: offsetSeconds(nodes) };
}

function offsetSeconds(nodes) {
  const value = name => nodes.map(node => attr(node, name)).findLast(value => value !== null);
  return number(value('presentationTimeOffset'), 0) / number(value('timescale'), 1, 1);
}

export async function openDash(url, request) {
  const { text, url: finalUrl } = await manifestText(url, request);
  if (/<!DOCTYPE\b/i.test(text)) throw new Error('지원하지 않는 DASH XML 선언입니다.');
  const mpd = new DOMParser().parseFromString(text, 'application/xml').documentElement;
  if (mpd.localName !== 'MPD') throw new Error('올바른 DASH 재생목록을 받지 못했습니다.');
  if (attr(mpd, 'type') === 'dynamic') {
    throw new Error('실시간 DASH입니다. 모든 조각이 확정된 다시보기 영상에서 저장할 수 있습니다.');
  }
  const periods = children(mpd, 'Period');
  if (periods.length !== 1) throw new Error('여러 Period로 구성된 DASH는 이 버전에서 지원하지 않습니다.');
  const period = periods[0];
  const periodDuration = isoSeconds(attr(period, 'duration')) || isoSeconds(attr(mpd, 'mediaPresentationDuration'));
  const video = [];
  const audio = [];
  let protectedTrack = false;
  let hasAudio = false;
  let planError;
  for (const adaptation of children(period, 'AdaptationSet')) {
    for (const rep of children(adaptation, 'Representation')) {
      const hierarchy = [mpd, period, adaptation, rep];
      const mime = attr(rep, 'mimeType') || attr(adaptation, 'mimeType') || '';
      const type = attr(rep, 'contentType') || attr(adaptation, 'contentType') || mime.split('/')[0] ||
        (attr(rep, 'height') ? 'video' : '');
      if (type !== 'video' && type !== 'audio') continue;
      if (type === 'audio') hasAudio = true;
      if (hierarchy.some(node => child(node, 'ContentProtection'))) {
        protectedTrack = true;
        continue;
      }
      try {
        let base = finalUrl;
        for (const node of hierarchy) {
          const path = child(node, 'BaseURL')?.textContent.trim();
          if (path) base = resolveUrl(path, base);
        }
        const plans = {
          SegmentTemplate: nodes => templatePlan(nodes, base, rep, periodDuration),
          SegmentList: nodes => listPlan(nodes, base),
          SegmentBase: nodes => {
            if (base === finalUrl || new URL(base).pathname.endsWith('/')) throw new Error(unsupportedAddressing);
            if (nodes.some(node => attr(child(node, 'Initialization'), 'sourceURL'))) throw new Error(unsupportedAddressing);
            return { segments: [{ url: base, range: null }], offset: offsetSeconds(nodes) };
          },
        };
        const addressing = hierarchy.flatMap(node => [...node.children]).findLast(node => Object.hasOwn(plans, node.localName));
        const scheme = addressing?.localName || 'SegmentBase';
        const plan = plans[scheme](hierarchy.map(node => child(node, scheme)).filter(Boolean));
        (type === 'video' ? video : audio).push({
          ...plan, mime, height: Number(attr(rep, 'height') || attr(adaptation, 'height')) || 0,
          bandwidth: Number(attr(rep, 'bandwidth')) || 0, language: attr(adaptation, 'lang') || '',
        });
      } catch (error) {
        planError = error;
      }
    }
  }
  if (protectedTrack) throw new Error('콘텐츠 보호가 표시된 DASH 스트림은 지원하지 않습니다.');
  if (!video.length) throw planError || new Error('DASH에서 저장할 동영상 트랙을 찾지 못했습니다.');
  if (!audio.length && hasAudio) {
    throw planError || new Error('DASH 음성 트랙을 불러올 수 없습니다.');
  }
  video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  audio.sort((a, b) => b.bandwidth - a.bandwidth);
  return { video, audio };
}

async function appendSegment(segment, writable, request) {
  const range = segment.range;
  const response = await request(segment.url, { headers: range ? { Range: 'bytes=' + range } : {} }, true);
  if (!response.ok || !response.body) throw new Error('조각을 받을 수 없습니다 (HTTP ' + response.status + ').');
  const [, receivedRange, total] = /^bytes (\d+-\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') || '') || [];
  if (range ? response.status !== 206 || receivedRange !== range || (segment.total && Number(total) !== segment.total)
    : response.status === 206) {
    response.body.cancel().catch(() => {});
    throw new Error('서버가 요청한 바이트 범위를 보내지 않았습니다.');
  }
  const mime = response.headers.get('content-type') || '';
  if (/^(?:text\/html|application\/json|text\/xml)/i.test(mime)) {
    response.body.cancel().catch(() => {});
    throw new Error('동영상 대신 오류 페이지가 반환되었습니다.');
  }
  let length = segment.length;
  if (range) {
    const [start, end] = range.split('-').map(Number);
    length = end - start + 1;
  }
  if (!length) {
    await response.body.pipeTo(writable, { preventClose: true });
    return;
  }
  let received = 0;
  await response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
  })).pipeTo(writable, { preventClose: true });
  if (received !== length) throw new Error('서버가 보낸 조각의 바이트 수가 일치하지 않습니다.');
}

export async function downloadDashTrack(plan, directory, type, request, signal, onSegment) {
  const handle = await directory.getFileHandle(type, { create: true });
  const writable = await handle.createWritable();
  try {
    for (const segment of plan.segments) {
      signal.throwIfAborted();
      await appendSegment(segment, writable, request);
      onSegment();
    }
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  const input = new Input({ source: new BlobSource(await handle.getFile()), formats: [MP4, MATROSKA] });
  try {
    const track = type === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
    if (!track) throw new Error('조각에서 ' + (type === 'video' ? '영상' : '음성') + ' 트랙을 찾지 못했습니다.');
    if (plan.expectedDuration) {
      const [start, end] = await Promise.all([track.getFirstTimestamp(), track.computeDuration()]);
      if (Math.abs(end - start - plan.expectedDuration) > 0.5) {
        throw new Error('받은 파일의 재생 길이가 플레이어에서 확인한 전체 길이와 다릅니다.');
      }
    }
    return { input, track, offset: plan.offset };
  } catch (error) {
    input.dispose();
    throw error;
  }
}
