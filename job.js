import { downloadDashTrack, openDash } from './dash.js';
import { describeHls, openHls } from './hls.js';
import { automaticDownload } from './automatic.js';
import { saveBuffered } from './buffered.js';
import { fileName } from './media.js';
import { writeMovie } from './mux.js';
import { makeFetch } from './stream-network.js';

const ui = Object.fromEntries(['kind', 'title', 'site', 'options', 'quality', 'audio', 'audio-label', 'status', 'progress',
  'detail', 'retry', 'cancel', 'save'].map(id => [id, document.getElementById(id)]));
const id = location.hash.slice(1);
let job;
let controller;
let hls;
let profile;
let inputKind;
let saving = false;
let segmentRequests = new Set();

function state(status, detail = '', progress = null, error = false) {
  ui.status.textContent = status;
  ui.status.classList.toggle('error', error);
  ui.detail.textContent = detail;
  ui.detail.hidden = !detail;
  ui.progress.hidden = error || progress === false;
  if (progress === null) ui.progress.removeAttribute('value');
  else ui.progress.value = Number(progress);
}

function qualityLabel(height, bandwidth) {
  return [height ? height + 'p' : '원본 화질', bandwidth ? (bandwidth / 1e6).toFixed(2) + ' Mbps' : ''].filter(Boolean).join(' · ');
}

function populate(select, values, label) {
  select.replaceChildren(...values.map((value, index) => new Option(label(value, index), index)));
}

function selectedVideo() {
  return profile.video[Number(ui.quality.value)];
}

function audioChoices() {
  const video = selectedVideo();
  return hls ? profile.audio.filter(choice => video.track.canBePairedWith(choice.track)) : profile.audio;
}

function updateAudio() {
  const choices = audioChoices();
  populate(ui.audio, choices, ({ language, bandwidth }, index) => [
    language && language !== 'und' ? language : '기본 음성 ' + (index + 1),
    bandwidth ? Math.round(bandwidth / 1000) + ' kbps' : '',
  ].filter(Boolean).join(' · '));
  ui['audio-label'].hidden = choices.length === 0;
  ui.audio.hidden = choices.length === 0;
}

function requestFor(signal) {
  return makeFetch(signal, (address, range) => {
    if (saving) segmentRequests.add(address + '\n' + (range || ''));
  });
}

async function primaryStream(alternatives, request) {
  if (alternatives.length === 1) return alternatives[0];
  if (!alternatives.length) throw new Error('이 플레이어에서 재생목록을 찾지 못했습니다.');
  if (alternatives.length > 12) throw new Error('이 플레이어에 재생목록이 여러 개 있어 현재 영상의 원본을 특정할 수 없습니다.');
  const resolved = await Promise.allSettled(alternatives.map(async stream =>
    stream.kind === 'hls' ? { ...stream, ...await describeHls(stream.url, request) } : stream));
  const choices = resolved.filter(result => result.status === 'fulfilled').map(result => result.value);
  const children = new Set(choices.flatMap(choice => [...(choice.children || [])]));
  const roots = choices.filter(choice => !children.has(choice.url) && !children.has(choice.loaded?.url));
  if (roots.length === 1) return roots[0];
  if (!roots.length) throw resolved.find(result => result.status === 'rejected')?.reason ||
    new Error('이 플레이어의 재생목록을 열 수 없습니다.');
  throw new Error('이 플레이어에 재생목록이 여러 개 있어 현재 영상의 원본을 특정할 수 없습니다.');
}

async function openProfile(source, request) {
  if (source.kind !== 'hls') return openDash(source.url, request);
  hls = openHls(source.url, request, source.loaded);
  const [videos, audio] = await Promise.all([hls.getVideoTracks(), hls.getAudioTracks()]);
  if (!videos.length) throw new Error('재생목록에 동영상 트랙이 없습니다.');
  const video = await Promise.all(videos.map(async track => ({
    track,
    height: await track.getDisplayHeight(),
    bandwidth: await track.getBitrate(),
  })));
  video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return { video, audio: await Promise.all(audio.map(async track => ({
    track,
    language: await track.getLanguageCode(),
    bandwidth: await track.getBitrate(),
  }))) };
}

function replayProfile() {
  const tracks = job.tracks.map(track => ({ ...track, offset: 0 }));
  return {
    video: tracks.filter(track => track.mime.startsWith('video/')),
    audio: tracks.filter(track => track.mime.startsWith('audio/')),
  };
}

async function prepare() {
  controller?.abort();
  hls?.dispose();
  hls = undefined;
  profile = undefined;
  controller = new AbortController();
  ui.save.disabled = true;
  ui.retry.hidden = true;
  ui.options.hidden = true;
  state('재생목록을 불러오는 중…', '동영상 조각과 트랙 정보를 확인하고 있습니다.');
  try {
    const request = requestFor(controller.signal);
    let kind = job.kind;
    if (job.automatic) {
      try {
        const source = await primaryStream(job.alternatives, request);
        profile = await openProfile(source, request);
        kind = source.kind;
      } catch (error) {
        if (!job.tracks && !job.playback) throw error;
        hls?.dispose();
        hls = undefined;
        profile = job.tracks ? replayProfile() : { video: [{}], audio: [] };
        kind = job.tracks ? 'mse' : 'buffer';
      }
    } else {
      profile = await openProfile(job, request);
    }
    inputKind = kind;
    ui.kind.textContent = kind === 'mse' || kind === 'buffer' ? '플레이어 조각' : kind.toUpperCase();
    populate(ui.quality, profile.video, ({ height, bandwidth }) => qualityLabel(height, bandwidth));
    updateAudio();
    ui.options.hidden = job.automatic;
    ui.save.hidden = job.automatic;
    ui.save.disabled = false;
    state('저장할 준비가 됐습니다.', '선택한 화질의 조각을 모아 MP4 한 파일로 저장합니다.', false);
    return true;
  } catch (error) {
    state('재생목록을 열 수 없습니다.', error.message, false, true);
    ui.retry.hidden = false;
    return false;
  }
}

async function saveHls(file, video, audio) {
  const signal = controller.signal;
  const tracks = [video, audio].filter(Boolean).map(({ track }) => ({ track, offset: 0 }));
  const [end, first] = await Promise.all([
    video.track.getDurationFromMetadata(), video.track.getFirstTimestamp(),
  ]);
  const duration = end > first ? end - first : 0;
  let lastUpdate = 0;
  await writeMovie(tracks, file, signal, time => {
    if (performance.now() - lastUpdate < 200) return;
    lastUpdate = performance.now();
    state('조각을 받아 MP4로 합치는 중…', '읽은 조각 요청 ' + segmentRequests.size + '개',
      duration ? Math.min(0.99, Math.max(0, time / duration)) : null);
  });
}

async function saveTracks(file, video, audio) {
  const root = await navigator.storage.getDirectory();
  const prefix = 'tracks-' + id;
  await navigator.locks.request(prefix, async () => {
    const { signal } = controller;
    signal.throwIfAborted();
    await root.removeEntry(prefix, { recursive: true }).catch(error => {
      if (error.name !== 'NotFoundError') throw error;
    });
    const directory = await root.getDirectoryHandle(prefix, { create: true });
    const inputs = [];
    const total = video.segments.length + (audio?.segments.length || 0);
    const pendingTracks = new AbortController();
    const trackSignal = AbortSignal.any([signal, pendingTracks.signal]);
    const request = requestFor(trackSignal);
    let received = 0;
    let failed;
    const onSegment = () => {
      received++;
      state('동영상 조각을 받는 중…', received + ' / ' + total + '개 조각', received / total * 0.9);
    };
    try {
      const tasks = [video, audio].map((plan, index) => plan &&
        downloadDashTrack(plan, directory, index === 0 ? 'video' : 'audio', request, trackSignal, onSegment)
          .then(result => { inputs[index] = result; })
          .catch(error => {
            failed ??= error;
            pendingTracks.abort();
          }));
      await Promise.all(tasks);
      if (failed) throw failed;
      state('영상과 음성을 합치는 중…', total + '개 조각 수신 완료', 0.93);
      const tracks = inputs.filter(Boolean);
      if (!audio) {
        const embedded = await inputs[0].input.getPrimaryAudioTrack();
        if (embedded) tracks.push({ track: embedded, offset: inputs[0].offset });
      }
      await writeMovie(tracks, file, signal, () => {});
    } finally {
      for (const item of inputs.filter(Boolean)) item.input.dispose();
      await root.removeEntry(prefix, { recursive: true }).catch(console.warn);
    }
  });
}

async function save() {
  if (!profile || saving) return;
  saving = true;
  ui.save.disabled = true;
  const filename = fileName(job.title, 'mp4');
  let file;
  if (!job.automatic) {
    try {
      file = await showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'MP4 동영상', accept: { 'video/mp4': ['.mp4'] } }],
      });
    } catch (error) {
      saving = false;
      ui.save.disabled = false;
      if (error.name !== 'AbortError') state('저장 위치를 열 수 없습니다.', error.message, false, true);
      return;
    }
  }
  ui.quality.disabled = true;
  ui.audio.disabled = true;
  ui.cancel.hidden = false;
  segmentRequests = new Set();
  state('동영상 조각을 받는 중…', '파일이 저장될 때까지 이 탭을 열어 두세요.');
  let canceled = false;
  const cancel = () => {
    canceled = true;
    ui.cancel.disabled = true;
    controller.abort();
  };
  const warnOnClose = event => { event.preventDefault(); event.returnValue = ''; };
  ui.cancel.addEventListener('click', cancel, { once: true });
  addEventListener('beforeunload', warnOnClose);
  try {
    const video = selectedVideo();
    const audio = audioChoices()[Number(ui.audio.value)];
    const writeBuffer = target => saveBuffered(id, job.playback, target, controller.signal,
      ({ duration, covered }) => state('플레이어에서 원본 조각을 받는 중…',
        duration ? Math.floor(covered) + ' / ' + Math.ceil(duration) + '초' : '원본 탭을 열어 두세요.',
        duration ? Math.min(0.9, covered / duration * 0.9) : null),
      () => state('영상과 음성 조각을 합치는 중…', '', 0.93));
    const write = async target => {
      if (inputKind === 'buffer') {
        await writeBuffer(target);
        return;
      }
      try {
        if (hls) await saveHls(target, video, audio);
        else await saveTracks(target, video, audio);
        return;
      } catch (error) {
        if (controller.signal.aborted || (!job.tracks && !job.playback)) throw error;
        hls?.dispose();
        hls = undefined;
        ui.kind.textContent = '플레이어 조각';
        if (job.tracks && inputKind !== 'mse') {
          const replay = replayProfile();
          try {
            await saveTracks(target, replay.video[0], replay.audio[0]);
            return;
          } catch (replayError) {
            if (!job.playback || controller.signal.aborted) throw replayError;
          }
        } else if (!job.playback) throw error;
        await writeBuffer(target);
      }
    };
    if (job.automatic) {
      await automaticDownload(id, filename, controller.signal, write,
        () => state('Chrome에서 파일을 저장하는 중…', filename));
    } else {
      await write(file);
    }
    state('저장 완료', file?.name || filename, 1);
  } catch (error) {
    state(canceled ? '저장을 취소했습니다.' : '동영상을 저장할 수 없습니다.',
      canceled ? '' : error.message, false, !canceled);
    controller.abort();
    hls?.dispose();
    hls = undefined;
    ui.retry.hidden = false;
  } finally {
    removeEventListener('beforeunload', warnOnClose);
    ui.cancel.removeEventListener('click', cancel);
    ui.cancel.hidden = true;
    ui.cancel.disabled = false;
    ui.quality.disabled = false;
    ui.audio.disabled = false;
    ui.save.disabled = controller.signal.aborted;
    saving = false;
  }
}

ui.quality.addEventListener('change', updateAudio);
ui.save.addEventListener('click', save);
ui.retry.addEventListener('click', async () => {
  if (await prepare() && job.automatic) await save();
});
try {
  const response = await chrome.runtime.sendMessage({ type: 'get-job', id });
  if (!response?.ok) throw new Error(response?.error || '다운로드 대상을 열 수 없습니다.');
  job = response;
  ui.title.textContent = job.title || '동영상';
  ui.site.textContent = new URL(job.url).hostname;
  ui.kind.textContent = job.kind.toUpperCase();
  ui.kind.hidden = false;
  ui.save.hidden = job.automatic;
  if (job.automatic && !job.autoStart) {
    state('다운로드를 다시 시작할 수 있습니다.', '', false);
    ui.retry.textContent = '다시 다운로드';
    ui.retry.hidden = false;
  } else if (await prepare() && job.autoStart) {
    await save();
  }
} catch (error) {
  state('다운로드 대상을 열 수 없습니다.', error.message, false, true);
}
