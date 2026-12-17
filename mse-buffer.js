const clipDockMseBuffer = (() => {
  const tracks = new WeakMap();
  const owned = new WeakMap();
  const jobs = new WeakMap();
  const batchSize = 16 * 1024 * 1024;
  const gap = 0.12;

  async function bytesAt(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }

  async function equal(a, b) {
    if (a.size !== b.size) return false;
    const block = 65536;
    for (let start = 0; start < a.size; start += block) {
      const end = Math.min(start + block, a.size);
      const [left, right] = await Promise.all([bytesAt(a, start, end), bytesAt(b, start, end)]);
      if (!left.every((value, index) => value === right[index])) return false;
    }
    return true;
  }

  async function box(blob, start, end) {
    if (end - start < 8) return null;
    const bytes = await bytesAt(blob, start, Math.min(start + 16, end));
    const view = new DataView(bytes.buffer);
    const type = String.fromCharCode(...bytes.subarray(4, 8));
    let size = view.getUint32(0);
    let header = 8;
    if (size === 1) {
      if (bytes.length < 16) return null;
      size = Number(view.getBigUint64(8));
      header = 16;
    }
    if (size < header || !Number.isSafeInteger(size)) throw new Error('Invalid MP4 box size');
    return size <= end - start ? { type, start, data: start + header, end: start + size } : null;
  }

  async function timestamp(blob, fragment) {
    for (let position = fragment.data; position < fragment.end;) {
      const child = await box(blob, position, fragment.end);
      if (!child) break;
      position = child.end;
      if (child.type !== 'traf') continue;
      for (let nested = child.data; nested < child.end;) {
        const field = await box(blob, nested, child.end);
        if (!field) break;
        nested = field.end;
        if (field.type !== 'tfdt' || field.end - field.data < 8) continue;
        const bytes = await bytesAt(blob, field.data, Math.min(field.data + 12, field.end));
        const view = new DataView(bytes.buffer);
        if (bytes[0] === 1 && bytes.length >= 12) return view.getBigUint64(4);
        if (bytes[0] === 0) return BigInt(view.getUint32(4));
      }
    }
    throw new Error('Missing fragment decode timestamp');
  }

  function rangesOf(time) {
    return Array.from({ length: time.length }, (_, index) => [time.start(index), time.end(index)]);
  }

  function addedRanges(after, before) {
    const added = [];
    for (const [start, end] of after) {
      let cursor = start;
      for (const [a, b] of before) {
        if (b <= cursor) continue;
        if (a >= end) break;
        if (a > cursor) added.push([cursor, a]);
        cursor = Math.max(cursor, b);
      }
      if (cursor < end) added.push([cursor, end]);
    }
    return added;
  }

  function accumulate(coverage, ranges) {
    for (let [start, end] of ranges) {
      let first = 0;
      while (first < coverage.length && coverage[first][1] + gap < start) first++;
      let last = first;
      while (last < coverage.length && coverage[last][0] <= end + gap) {
        start = Math.min(start, coverage[last][0]);
        end = Math.max(end, coverage[last][1]);
        last++;
      }
      coverage.splice(first, last - first, [start, end]);
    }
  }

  function empty(track, state) {
    track.revision++;
    track.parts.clear();
    track.sent.clear();
    track.init = null;
    track.tail = null;
    track.coverage = [];
    track.deferred = [];
    track.pending = null;
    track.state = state;
  }

  function add(source, buffer, mime) {
    if (!/^(?:video|audio)\/(?:mp4|webm)$/.test(mime)) return;
    const track = {
      mime, parts: new Map(), sent: new Set(), init: null, offset: null, coverage: [], deferred: [],
      tail: null, pending: null, state: null, dropped: false, serial: 0, revision: 0,
      reading: 0, queue: Promise.resolve(),
    };
    tracks.set(buffer, track);
    if (!owned.has(source)) {
      owned.set(source, new Set());
      source.addEventListener('sourceclose', () => {
        for (const item of owned.get(source)) empty(item, 'source');
        owned.get(source).clear();
      });
    }
    owned.get(source).add(track);
    buffer.addEventListener('update', () => {
      const pending = track.pending;
      track.pending = null;
      if (!pending || track.state) return;

      const added = addedRanges(rangesOf(buffer.buffered), pending.before);
      const revision = track.revision;
      track.reading++;
      track.queue = track.queue.then(async () => {
        if (track.revision !== revision || track.state) return;
        const result = await parse(track, pending.blob);
        if (track.revision !== revision || track.state) return;
        if (result.parts.length) {
          if (track.offset !== null && track.offset !== pending.offset) throw new Error('Changed timestamp offset');
          track.offset = pending.offset;
        }
        track.init = result.init;
        track.tail = result.tail;
        track.serial = result.serial;
        for (const [key, blob] of result.parts) {
          if (!track.parts.has(key) && !track.sent.has(key)) track.parts.set(key, blob);
        }
        if (track.tail) track.deferred.push(...added);
        else {
          accumulate(track.coverage, [...track.deferred, ...added]);
          track.deferred = [];
        }
      }).catch(error => {
        if (track.revision === revision) {
          empty(track, ['NotReadableError', 'QuotaExceededError'].includes(error?.name) ? 'storage' : 'format');
        }
      }).finally(() => { track.reading--; });
    });
    buffer.addEventListener('error', () => empty(track, 'format'));
    buffer.addEventListener('abort', () => { track.pending = null; });
  }

  function append(buffer, sourceBytes) {
    const track = tracks.get(buffer);
    if (!track || track.state || !sourceBytes?.byteLength) return;
    if (buffer.mode !== 'segments' || !Number.isFinite(buffer.timestampOffset)) {
      empty(track, 'format');
      return;
    }
    try {
      track.pending = {
        blob: new Blob([sourceBytes]),
        offset: buffer.timestampOffset,
        before: rangesOf(buffer.buffered),
      };
    } catch {
      empty(track, 'storage');
    }
  }

  async function parse(track, incoming) {
    const { mime, serial } = track;
    let { init } = track;
    if (mime.endsWith('/webm')) {
      if (!serial) {
        const bytes = await bytesAt(incoming, 0, 4);
        if (bytes.length !== 4 || new DataView(bytes.buffer).getUint32(0) !== 0x1a45dfa3) {
          throw new Error('Missing WebM initialization');
        }
      }
      return { init, serial: serial + 1, tail: null, parts: [[serial, incoming]] };
    }

    const blob = track.tail ? new Blob([track.tail, incoming]) : incoming;
    const parts = [];
    let position = 0;
    let beginning = null;
    let fragment = null;
    while (position < blob.size) {
      const current = await box(blob, position, blob.size);
      if (!current) break;
      position = current.end;
      if (current.type === 'ftyp') {
        beginning = current.start;
      } else if (current.type === 'moov') {
        const next = blob.slice(beginning ?? current.start, current.end);
        if (init && !await equal(init, next)) throw new Error('Changed MP4 initialization');
        init ||= next;
        beginning = null;
      } else if (current.type === 'moof') {
        if (fragment) throw new Error('Missing MP4 media data');
        fragment = current;
      } else if (current.type === 'mdat') {
        if (!fragment) throw new Error('Missing MP4 movie fragment');
        parts.push([await timestamp(blob, fragment), blob.slice(fragment.start, current.end)]);
        fragment = null;
      }
    }
    const remainder = fragment?.start ?? beginning ?? position;
    const tail = remainder < blob.size ? blob.slice(remainder) : null;
    return { init, serial, tail, parts };
  }

  function snapshot(source, declared, session, ack, discard) {
    const selected = [...source.sourceBuffers].map(buffer => tracks.get(buffer)).filter(Boolean);
    if (!selected.length) return { state: 'unavailable' };
    const video = selected.filter(track => track.mime.startsWith('video/'));
    const audio = selected.filter(track => track.mime.startsWith('audio/'));
    if (video.length !== 1 || audio.length > 1) return { state: 'format' };
    const picked = [...video, ...audio];
    const problem = picked.find(track => track.state);
    if (problem) return { state: problem.state };

    const duration = source.readyState === 'ended' ? source.duration : declared;
    const canSeek = picked.every(track => track.mime.endsWith('/mp4'));
    const covered = Math.min(...picked.map(track => {
      const range = track.coverage[0];
      return range?.[0] <= gap ? range[1] : 0;
    }));
    const partsReady = picked.every(track => (track.parts.size || track.sent.size) && !track.tail && !track.reading && !track.pending &&
      (track.mime.endsWith('/webm') || track.init));
    const complete = Number.isFinite(duration) && partsReady && covered + 0.24 >= duration;
    const fields = { duration, covered, canSeek, dropped: picked.some(track => track.dropped) };
    if (!session) return { state: complete ? 'ready' : 'waiting' };

    let job = jobs.get(source);
    if (!job) {
      job = { session, pending: [], initialized: new Set(), picked, discard };
      jobs.set(source, job);
    }
    if (job.session !== session) return { state: 'busy' };
    if (picked.length !== job.picked.length || picked.some((track, index) => track !== job.picked[index])) {
      return { state: 'format' };
    }
    if (ack) {
      for (const { track, key } of job.pending) {
        if (key === null) job.initialized.add(track);
        else {
          track.sent.add(key);
          if (job.discard) track.parts.delete(key);
        }
      }
      job.pending = [];
    }
    if (!job.pending.length) {
      let size = 0;
      for (const [index, track] of picked.entries()) {
        if (track.init && !job.initialized.has(track)) {
          job.pending.push({ track, index, key: null, blob: track.init });
          size += track.init.size;
        }
        for (const [key, blob] of track.parts) {
          if (size >= batchSize) break;
          if (track.sent.has(key)) continue;
          job.pending.push({ track, index, key, blob });
          size += blob.size;
        }
      }
    }
    if (!job.pending.length && complete) {
      return { state: 'ready', ...fields, tracks: picked.map(({ mime, offset }) => ({ mime, offset: -offset })) };
    }
    return {
      state: 'waiting', ...fields,
      parts: job.pending.map(({ index, key, blob }) => ({ index, key, blob })),
    };
  }

  function stop(source, session) {
    const job = jobs.get(source);
    if (!job || job.session !== session) return;
    jobs.delete(source);
    for (const track of job.picked) {
      if (!track.sent.size) continue;
      track.sent.clear();
      if (!job.discard) continue;
      track.revision++;
      track.parts.clear();
      track.coverage = [];
      track.deferred = [];
      track.tail = null;
      track.pending = null;
      track.dropped = true;
    }
  }

  async function refill(source, session, from) {
    if (jobs.get(source)?.session !== session || source.readyState !== 'open') return false;
    const candidates = [...source.sourceBuffers].filter(buffer =>
      tracks.get(buffer)?.mime.endsWith('/mp4') && !buffer.updating);
    const removed = await Promise.all(candidates.map(async buffer => {
      const range = rangesOf(buffer.buffered).find(([a, b]) => a <= from + gap && b > from + 0.24);
      if (!range) return false;
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer);
          buffer.removeEventListener('updateend', done);
          if (error) reject(error);
          else resolve();
        };
        const done = () => finish();
        const timer = setTimeout(done, 1100);
        buffer.addEventListener('updateend', done, { once: true });
        try {
          buffer.remove(Math.max(0, from), range[1]);
        } catch (error) {
          finish(error);
        }
      });
      return true;
    }));
    return removed.some(Boolean);
  }

  return { add, append, snapshot, stop, refill, change: buffer => {
    const track = tracks.get(buffer);
    if (track) empty(track, 'format');
  } };
})();
