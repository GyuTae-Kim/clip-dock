import { t } from './i18n.js';
import {
  EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource,
  Mp4OutputFormat, Output, StreamTarget,
} from './vendor/mediabunny.min.mjs';

function cover(ranges, start, end) {
  let first = ranges.length;
  while (first && ranges[first - 1][1] + 0.12 >= start) first--;
  let last = first;
  while (last < ranges.length && ranges[last][0] <= end + 0.12) {
    start = Math.min(start, ranges[last][0]);
    end = Math.max(end, ranges[last][1]);
    last++;
  }
  ranges.splice(first, last - first, [start, end]);
  if (ranges.length > 512) throw new Error(t('too_many_gaps') + ' (CD-130-BUFFER-TIME)');
}

export async function writeMovie(tracks, file, signal, onTime, expectedDuration = null) {
  const format = new Mp4OutputFormat({ fastStart: 'fragmented' });
  const supported = format.getSupportedCodecs();
  const streams = await Promise.all(tracks.map(async ({ track, offset }) => {
    const [codec, decoderConfig, start] = await Promise.all([
      track.getCodec(), track.getDecoderConfig(), track.getFirstTimestampOrNull(),
    ]);
    if (!supported.includes(codec) || !decoderConfig || start === null) {
      throw new Error(t('unsupported_mp4_codec'));
    }
    const video = track.isVideoTrack();
    const source = video ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
    const metadata = video ? { rotation: await track.getRotation() } : {};
    return { track, video, source, metadata, decoderConfig, offset, start };
  }));
  const startTime = Math.min(...streams.map(stream => stream.start - stream.offset));
  const writable = await file.createWritable({ mode: 'exclusive' });
  const target = new StreamTarget(new WritableStream({
    write: async chunk => {
      signal.throwIfAborted();
      await writable.write(chunk);
    },
  }), { chunked: true, chunkSize: 1024 * 1024 });
  const output = new Output({ format, target });
  const onAbort = () => { void output.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    for (const stream of streams) {
      if (stream.video) output.addVideoTrack(stream.source, stream.metadata);
      else output.addAudioTrack(stream.source, stream.metadata);
    }
    await output.start();
    const pumps = streams.map(async stream => {
      let hasPackets = false;
      const ranges = [];
      const sink = new EncodedPacketSink(stream.track);
      for await (const packet of sink.packets()) {
        signal.throwIfAborted();
        const timestamp = packet.timestamp - stream.offset - startTime;
        await stream.source.add(packet.clone({ timestamp }), hasPackets ? undefined : { decoderConfig: stream.decoderConfig });
        hasPackets = true;
        if (expectedDuration) cover(ranges, timestamp, timestamp + packet.duration);
        if (stream.video) onTime(timestamp + packet.duration);
      }
      stream.source.close();
      if (!hasPackets) throw new Error(t('no_stream_data'));
      if (expectedDuration && (ranges.length !== 1 || ranges[0][0] > 0.24 ||
          Math.abs(ranges[0][1] - expectedDuration) > 0.5)) {
        throw new Error(t('output_has_gaps') + ' (CD-130-BUFFER-TIME)');
      }
    });
    await Promise.all(pumps);
    await output.finalize();
    signal.throwIfAborted();
    await writable.close();
  } catch (error) {
    await output.cancel().catch(() => {});
    await writable.abort().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
