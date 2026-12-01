import { InputClock, PACKET_JITTER_SECONDS } from './input-clock.mjs';

const BATCH_FRAMES = 2048;
const STARTUP_TIMEOUT_MS = 1200;

export class MicrophoneSamples {
  constructor(sampleRate, onSamples) {
    this.sampleRate = sampleRate;
    this.onSamples = onSamples;
    this.clock = new InputClock(sampleRate);
    this.batch = new Float32Array(BATCH_FRAMES);
    this.used = 0;
    this.nextSample = 0;
    this.firstSample = 0;
    this.previousFrames = 0;
    this.expectedTime = undefined;
  }

  push(samples, timestamp) {
    const time = timestamp / 1e6;
    const gap = time - this.expectedTime;
    if (gap > PACKET_JITTER_SECONDS) {
      // Infer missing frames when the jump is consistent with a whole
      // capture packet, allowing for timestamp rounding.
      const missing = gap * this.sampleRate;
      const packetFrames = Math.round(missing / this.previousFrames) * this.previousFrames;
      if (packetFrames > 0 && Math.abs(packetFrames - missing) <= this.sampleRate * 0.0005) {
        this.flush();
        this.nextSample += packetFrames;
      }
    }
    this.expectedTime = time + samples.length / this.sampleRate;
    this.previousFrames = samples.length;
    this.clock.observe(samples.length, timestamp);

    let offset = 0;
    while (offset < samples.length) {
      if (!this.used) this.firstSample = this.nextSample;
      const count = Math.min(this.batch.length - this.used, samples.length - offset);
      this.batch.set(samples.subarray(offset, offset + count), this.used);
      this.used += count;
      this.nextSample += count;
      offset += count;
      if (this.used === this.batch.length) this.flush();
    }
  }

  flush() {
    if (!this.used) return;
    this.onSamples(this.batch.subarray(0, this.used), this.firstSample, this.clock.scale);
    this.used = 0;
  }
}

async function readPacket(reader) {
  const { done, value } = await reader.read();
  if (done) return null;
  try {
    const { sampleRate, numberOfFrames, timestamp } = value;
    const samples = new Float32Array(numberOfFrames);
    value.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
    return { samples, timestamp, sampleRate };
  } finally {
    value.close();
  }
}

export async function openDirectMicrophone(track, signal) {
  if (signal.aborted || typeof globalThis.MediaStreamTrackProcessor !== 'function') return null;
  let reader;
  try {
    reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 32 }).readable.getReader();
  } catch {
    return null;
  }

  let closing;
  function close() {
    closing ??= reader.cancel().catch(() => {}).then(() => {
      signal.removeEventListener('abort', close);
      reader.releaseLock();
    });
    return closing;
  }
  signal.addEventListener('abort', close, { once: true });
  const timeout = setTimeout(close, STARTUP_TIMEOUT_MS);
  let first;
  try {
    first = await readPacket(reader);
  } catch {
    // Some implementations of the track processor only expose video.
  } finally {
    clearTimeout(timeout);
  }
  if (closing || !first || !Number.isFinite(first.sampleRate) || first.sampleRate <= 0 || !first.samples.length) {
    await close();
    return null;
  }

  const { sampleRate } = first;
  return {
    sampleRate,
    async run(onSamples) {
      const input = new MicrophoneSamples(sampleRate, onSamples);
      try {
        let packet = first;
        first = null;
        while (!signal.aborted && packet) {
          if (packet.sampleRate !== sampleRate || !packet.samples.length) throw new Error('Microphone format changed.');
          input.push(packet.samples, packet.timestamp);
          packet = await readPacket(reader);
        }
      } finally {
        await close();
      }
    },
  };
}
