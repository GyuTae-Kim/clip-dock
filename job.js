import { localizePage, t } from './i18n.js';
import { downloadDashTrack, openDash } from './dash.js';
import { describeHls, openHls } from './hls.js';
import { automaticDownload } from './automatic.js';
import { saveBuffered } from './buffered.js';
import { fileName } from './media.js';
import { writeMovie } from './mux.js';
import { SegmentTransfer } from './segments.js';
import { makeFetch, YouTubeDownloadError } from './stream-network.js';

localizePage();

const ui = Object.fromEntries(['kind', 'title', 'site', 'options', 'quality', 'audio', 'audio-field', 'status', 'progress',
  'progress-box', 'progress-value', 'detail', 'retry', 'pause', 'transfer-note', 'storage-note', 'cancel', 'downloads', 'save',
  'output-settings', 'output-filename', 'estimate']
  .map(id => [id, document.getElementById(id)]));
const progressFormat = new Intl.NumberFormat(document.documentElement.lang, { style: 'percent' });
const id = location.hash.slice(1);
let job;
let controller;
let hls;
let profile;
let inputKind;
let streamSource;
let saving = false;
let preparedFilename = '';
let transfer;
let segmentRequests = new Set();
let estimateRevision = 0;

function state(status, detail = '', progress = null, tone = '') {
  if (ui.status.textContent !== status) ui.status.textContent = status;
  ui['progress-box'].dataset.tone = tone;
  ui.detail.textContent = detail;
  ui.detail.hidden = !detail;
  ui.progress.hidden = tone === 'error' || progress === false;
  const hasPercentage = !ui.progress.hidden && Number.isFinite(progress);
  ui['progress-value'].hidden = !hasPercentage;
  if (hasPercentage) ui['progress-value'].textContent = progressFormat.format(progress);
  if (progress === null) ui.progress.removeAttribute('value');
  else ui.progress.value = Number(progress);
}

async function reportDownload(status, detail) {
  if (!job?.automatic) return;
  await chrome.runtime.sendMessage({ type: 'job-status', id, status, detail }).catch(() => {});
}

function qualityLabel(height, bandwidth) {
  return [height ? height + 'p' : t('original_quality'), bandwidth ? (bandwidth / 1e6).toFixed(2) + ' Mbps' : ''].filter(Boolean).join(' · ');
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
    language && language !== 'und' ? language : t('default_audio', index + 1),
    bandwidth ? Math.round(bandwidth / 1000) + ' kbps' : '',
  ].filter(Boolean).join(' · '));
  ui['audio-field'].hidden = choices.length === 0;
  void updateEstimate();
}

async function trackDuration(track) {
  const [end, start] = await Promise.all([track.getDurationFromMetadata(), track.getFirstTimestamp()]);
  return end - start;
}

async function updateEstimate() {
  if (!job.configure || !profile) return;
  const video = selectedVideo();
  const audio = audioChoices()[Number(ui.audio.value)];
  const revision = ++estimateRevision;
  ui.estimate.hidden = true;
  const duration = profile.duration || (video.track && await trackDuration(video.track).catch(() => 0));
  if (revision !== estimateRevision || !Number.isFinite(duration) || duration <= 0) return;
  const seconds = Math.round(duration);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60];
  const time = clock.slice(clock[0] ? 0 : 1).map(part => String(part).padStart(2, '0')).join(':');
  const labels = [t('estimated_duration', time)];
  // The HLS variant's advertised bandwidth includes its paired renditions.
  const bandwidth = hls ? video.averageBandwidth || video.bandwidth :
    video.bandwidth > 0 && (!audio || audio.bandwidth > 0) ? video.bandwidth + (audio?.bandwidth || 0) : 0;
  if (bandwidth > 0) {
    const megabytes = duration * bandwidth / 8e6;
    const formatter = new Intl.NumberFormat(document.documentElement.lang, {
      style: 'unit', unit: megabytes >= 1000 ? 'gigabyte' : 'megabyte', maximumFractionDigits: 2,
    });
    labels.push(t('estimated_output_size', formatter.format(megabytes >= 1000 ? megabytes / 1000 : megabytes)));
  }
  ui.estimate.textContent = labels.join(' · ');
  ui.estimate.hidden = false;
}

function requestFor(signal, source = streamSource) {
  return makeFetch(signal, (address, range) => {
    if (saving) segmentRequests.add(address + '\n' + (range || ''));
  }, () => transfer, source);
}

function toggleTransfer(paused, reason) {
  ui.pause.textContent = t(paused ? 'resume_segments' : 'pause_segments');
  ui['transfer-note'].textContent = reason ? t('segments_paused_error', reason) : t('segments_paused');
  ui['transfer-note'].hidden = !paused;
}

async function primaryStream(alternatives, signal) {
  if (alternatives.length === 1) return alternatives[0];
  if (!alternatives.length) throw new Error(t('no_player_playlist'));
  if (alternatives.length > 12) throw new Error(t('ambiguous_playlist'));
  const resolved = await Promise.allSettled(alternatives.map(async stream =>
    stream.kind === 'hls' ? { ...stream, ...await describeHls(stream.url, requestFor(signal, stream.source ?? job.source)) } : stream));
  const choices = resolved.filter(result => result.status === 'fulfilled').map(result => result.value);
  const children = new Set(choices.flatMap(choice => [...(choice.children || [])]));
  const roots = choices.filter(choice => !children.has(choice.url) && !children.has(choice.loaded?.url));
  if (roots.length === 1) return roots[0];
  if (!roots.length) throw resolved.find(result => result.status === 'rejected')?.reason ||
    new Error(t('player_playlist_failed'));
  throw new Error(t('ambiguous_playlist'));
}

async function openProfile(source, request) {
  if (source.kind !== 'hls') return openDash(source.url, request);
  hls = openHls(source.url, request, source.loaded);
  const [videos, audio] = await Promise.all([hls.getVideoTracks(), hls.getAudioTracks()]);
  if (!videos.length) throw new Error(t('no_video_track'));
  const video = await Promise.all(videos.map(async track => ({
    track,
    height: await track.getDisplayHeight(),
    bandwidth: await track.getBitrate(),
    averageBandwidth: await track.getAverageBitrate(),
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
  streamSource = job.source;
  estimateRevision++;
  controller = new AbortController();
  ui.save.disabled = true;
  ui.save.hidden = true;
  ui.retry.hidden = true;
  ui.retry.textContent = t('reopen_playlist');
  ui.downloads.hidden = true;
  ui.options.hidden = true;
  ui['output-settings'].hidden = true;
  state(t('loading_playlist'), t('checking_segments'));
  void reportDownload('saving');
  try {
    let kind = job.kind;
    if (job.kind === 'blob') {
      try {
        const source = await primaryStream(job.alternatives, controller.signal);
        streamSource = source.source ?? job.source;
        profile = await openProfile(source, requestFor(controller.signal));
        if (!source.linked && job.expectedDuration > 0) {
          const track = profile.video[0].track;
          const duration = profile.duration || (track && await trackDuration(track).catch(() => 0));
          if (Number.isFinite(duration) && duration > 0 &&
              Math.abs(duration - job.expectedDuration) > Math.max(0.6, job.expectedDuration * 0.005)) {
            throw new Error(t('video_duration_mismatch'));
          }
        }
        kind = source.kind;
      } catch (error) {
        if (error instanceof YouTubeDownloadError || (!job.tracks && !job.playback)) throw error;
        hls?.dispose();
        hls = undefined;
        streamSource = job.source;
        profile = job.tracks ? replayProfile() : { video: [{}], audio: [] };
        kind = job.tracks ? 'mse' : 'buffer';
      }
    } else {
      profile = await openProfile(job, requestFor(controller.signal));
    }
    inputKind = kind;
    ui.kind.textContent = kind === 'mse' || kind === 'buffer' ? t('player_segments') : kind.toUpperCase();
    populate(ui.quality, profile.video, ({ height, bandwidth }) => qualityLabel(height, bandwidth));
    updateAudio();
    ui.options.hidden = job.kind === 'blob';
    ui['output-settings'].hidden = !job.configure;
    ui.save.hidden = job.kind === 'blob';
    ui.save.disabled = false;
    state(t('ready_to_save'), t('save_quality_detail'), false, 'ready');
    return true;
  } catch (error) {
    state(t('playlist_open_failed'), error.message, false, 'error');
    ui.retry.hidden = false;
    await reportDownload('failed', error.message);
    return false;
  }
}

async function saveHls(file, video, audio) {
  const signal = controller.signal;
  const tracks = [video, audio].filter(Boolean).map(({ track }) => ({ track, offset: 0 }));
  const duration = await trackDuration(video.track);
  let lastUpdate = 0;
  await writeMovie(tracks, file, signal, time => {
    if (performance.now() - lastUpdate < 200) return;
    lastUpdate = performance.now();
    state(t('combining_mp4'), t('segment_requests', segmentRequests.size),
      duration > 0 ? Math.min(0.99, Math.max(0, time / duration)) : null);
  });
}

async function saveTracks(file, video, audio, source = streamSource) {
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
    const request = requestFor(trackSignal, source);
    let received = 0;
    let failed;
    const onSegment = () => {
      received++;
      state(t('receiving_segments'), t('received_progress', received, total), received / total * 0.9);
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
      state(t('combining_av'), t('segments_received', total), 0.93);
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
  if ((!profile && !preparedFilename) || saving) return;
  saving = true;
  void reportDownload('saving');
  ui.save.disabled = true;
  ui.retry.hidden = true;
  ui.downloads.hidden = true;
  const filename = preparedFilename || fileName(ui['output-filename'].value.trim() || job.title, 'mp4');
  const delivery = new AbortController();
  const signal = preparedFilename ? delivery.signal : AbortSignal.any([controller.signal, delivery.signal]);
  if (!preparedFilename && (inputKind === 'hls' || inputKind === 'dash' || inputKind === 'mse')) {
    transfer = new SegmentTransfer(id, toggleTransfer);
    const activeTransfer = transfer;
    ui.pause.hidden = false;
    void navigator.storage.estimate().then(({ quota, usage }) => {
      if (transfer !== activeTransfer || !Number.isFinite(quota - usage)) return;
      const available = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 1 })
        .format(Math.max(0, quota - usage) / 1e9);
      ui['storage-note'].textContent = t('temporary_storage_available', available);
      ui['storage-note'].hidden = false;
    }).catch(() => {});
  }
  ui.quality.disabled = true;
  ui.audio.disabled = true;
  ui['output-filename'].disabled = true;
  if (job.configure) ui['output-filename'].value = filename;
  ui.cancel.hidden = false;
  segmentRequests = new Set();
  if (!preparedFilename) state(t('receiving_segments'), t('keep_download_tab_open'));
  let canceled = false;
  let result = 'complete';
  let problem;
  const cancel = () => {
    canceled = true;
    ui.cancel.disabled = true;
    if (preparedFilename) delivery.abort();
    else controller.abort();
  };
  const warnOnClose = event => { event.preventDefault(); event.returnValue = ''; };
  ui.cancel.addEventListener('click', cancel, { once: true });
  addEventListener('beforeunload', warnOnClose);
  try {
    const writeBuffer = target => saveBuffered(id, job.playback, target, controller.signal,
      ({ duration, covered, seeking }) => state(t(seeking ? 'seeking_player_segments' : 'receiving_player_segments'),
        duration ? t('time_progress', Math.floor(covered), Math.ceil(duration)) : t('keep_source_tab_open'),
        duration ? Math.min(0.9, covered / duration * 0.9) : null),
      () => state(t('combining_av_segments'), '', 0.93));
    const write = async target => {
      const video = selectedVideo();
      const audio = audioChoices()[Number(ui.audio.value)];
      if (inputKind === 'buffer') {
        await writeBuffer(target);
        return;
      }
      try {
        if (hls) await saveHls(target, video, audio);
        else await saveTracks(target, video, audio);
        return;
      } catch (error) {
        if (error instanceof YouTubeDownloadError || controller.signal.aborted || (!job.tracks && !job.playback)) throw error;
        hls?.dispose();
        hls = undefined;
        ui.kind.textContent = t('player_segments');
        if (job.tracks && inputKind !== 'mse') {
          const replay = replayProfile();
          try {
            await saveTracks(target, replay.video[0], replay.audio[0], job.source);
            return;
          } catch (replayError) {
            if (replayError instanceof YouTubeDownloadError || !job.playback || controller.signal.aborted) throw replayError;
          }
        } else if (!job.playback) throw error;
        await writeBuffer(target);
      }
    };
    const finishMovie = async target => {
      await write(target);
      await transfer?.wait(signal);
    };
    await automaticDownload(id, filename, signal, preparedFilename ? null : finishMovie, () => {
      preparedFilename = filename;
      ui.pause.hidden = true;
      state(t('chrome_saving'), filename);
    });
    preparedFilename = '';
    state(t('save_complete'), filename, 1, 'success');
    ui.downloads.hidden = false;
  } catch (error) {
    result = canceled ? 'canceled' : 'failed';
    problem = error.message;
    if (preparedFilename && error.name !== 'NotFoundError') {
      state(t('mp4_ready_retry'), canceled ? filename : error.message, false, 'ready');
      ui.retry.textContent = t('save_prepared_mp4');
    } else {
      preparedFilename = '';
      state(canceled ? t('save_canceled') : t('save_failed'),
        canceled ? '' : error.message, false, canceled ? '' : 'error');
      controller.abort();
      hls?.dispose();
      hls = undefined;
      ui.retry.textContent = t('reopen_playlist');
    }
    ui.retry.hidden = false;
  } finally {
    removeEventListener('beforeunload', warnOnClose);
    ui.cancel.removeEventListener('click', cancel);
    ui.cancel.hidden = true;
    ui.cancel.disabled = false;
    ui.pause.hidden = true;
    ui['storage-note'].hidden = true;
    toggleTransfer(false);
    const finishedTransfer = transfer;
    transfer = undefined;
    await finishedTransfer?.clear().catch(console.warn);
    ui.quality.disabled = Boolean(preparedFilename);
    ui.audio.disabled = Boolean(preparedFilename);
    ui['output-filename'].disabled = Boolean(preparedFilename);
    ui.save.disabled = Boolean(preparedFilename) || controller.signal.aborted;
    saving = false;
  }
  await reportDownload(result, problem);
}

ui.quality.addEventListener('change', updateAudio);
ui.audio.addEventListener('change', updateEstimate);
ui.save.addEventListener('click', save);
ui.pause.addEventListener('click', () => {
  if (transfer?.pending) transfer.resume();
  else transfer?.pause();
});
ui.downloads.addEventListener('click', () => chrome.tabs.create({ url: 'chrome://downloads/' }));
ui.retry.addEventListener('click', async () => {
  if (preparedFilename) return save();
  if (await prepare() && (job.automatic || job.kind === 'blob')) await save();
});
try {
  const response = await chrome.runtime.sendMessage({ type: 'get-job', id });
  if (!response?.ok) throw new Error(response?.error || t('job_open_failed'));
  job = response;
  ui.title.textContent = job.title || t('video');
  if (job.configure) ui['output-filename'].value = fileName(job.title, 'mp4');
  ui.site.textContent = new URL(job.url).hostname;
  ui.kind.textContent = job.kind.toUpperCase();
  ui.kind.hidden = false;
  if (job.kind === 'blob' && !job.autoStart) {
    state(t('download_can_restart'), '', false);
    ui.retry.textContent = t('redownload');
    ui.retry.hidden = false;
  } else if (await prepare() && job.autoStart) {
    await save();
  }
} catch (error) {
  state(t('job_open_failed'), error.message, false, 'error');
}
