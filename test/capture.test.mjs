import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { WatchAnalyzer } from '../app/analyzer.mjs';
import { createWatchAudio } from '../app/demo.mjs';
import { MicrophoneSamples, openDirectMicrophone } from '../app/microphone-input.mjs';

test('the microphone worklet sends complete, sample-ordered batches into the analyzer', async () => {
  const rate = 48000;
  const analyzer = new WatchAnalyzer(rate);
  const audio = createWatchAudio(rate);
  const source = await readFile(new URL('../app/capture.mjs', import.meta.url), 'utf8');
  let processor;
  let sent = 0;
  const scope = {
    currentFrame: 8192,
    AudioWorkletProcessor: class {
      port = {
        postMessage({ firstFrame, samples }, transfer) {
          assert.equal(transfer[0], samples.buffer);
          assert.equal(samples.length, 2048);
          assert.equal(firstFrame, 8192 + sent);
          sent += samples.length;
          analyzer.push(samples, firstFrame - 8192);
        },
      };
    },
    registerProcessor(name, constructor) {
      assert.equal(name, 'microphone-capture');
      processor = new constructor();
    },
  };
  runInNewContext(source, scope);
  const frames = rate * 10;
  for (let offset = 0; offset < frames; offset += 127) {
    scope.currentFrame = 8192 + offset;
    assert.equal(processor.process([[audio(Math.min(127, frames - offset))]]), true);
  }
  assert.equal(sent, Math.floor(frames / 2048) * 2048);
  assert.equal(analyzer.reading.beatRate, 28800);
  assert.ok(Math.abs(analyzer.reading.rate - 12.4) < 0.6);
});

test('preserves the sample clock across a missing render block', async () => {
  const rate = 48000;
  const analyzer = new WatchAnalyzer(rate);
  const audio = createWatchAudio(rate, { jitter: 0 });
  const source = await readFile(new URL('../app/capture.mjs', import.meta.url), 'utf8');
  const frames = 20 * rate;
  const gapAt = 256 * Math.floor(8 * rate / 256) + 128;
  let processor;
  let end = 0;
  const missing = [];
  const scope = {
    currentFrame: 0,
    AudioWorkletProcessor: class {
      port = {
        postMessage({ firstFrame, samples }) {
          if (firstFrame !== end) missing.push(firstFrame - end);
          end = firstFrame + samples.length;
          analyzer.push(samples, firstFrame);
        },
      };
    },
    registerProcessor(_name, constructor) {
      processor = new constructor();
    },
  };
  runInNewContext(source, scope);
  for (let offset = 0; offset < frames; offset += 128) {
    scope.currentFrame = offset;
    const samples = audio(128);
    processor.process(offset === gapAt ? [[]] : [[samples]]);
  }
  assert.deepEqual(missing, [128]);
  assert.equal(analyzer.time, end / rate);
  assert.equal(analyzer.reading?.beatRate, 28800);
  assert.ok(Math.abs(analyzer.reading.rate - 12.4) < 0.4);
});

test('direct microphone batches preserve its sample rate and do not retime timestamp jitter', () => {
  const rate = 44100;
  const packetSize = 441;
  const analyzer = new WatchAnalyzer(rate);
  const audio = createWatchAudio(rate, { jitter: 0 });
  let end = 0;
  const gaps = [];
  const input = new MicrophoneSamples(rate, (samples, firstSample, scale) => {
    assert.equal(scale, null);
    if (firstSample !== end) gaps.push(firstSample - end);
    end = firstSample + samples.length;
    analyzer.push(samples, firstSample);
  });

  for (let packet = 0; packet < 2000; packet++) {
    const samples = audio(packetSize);
    if (packet === 801) continue;
    const jitter = (packet % 7 - 3) * 41;
    input.push(samples, 10000000 + packet * 10000 + jitter);
  }
  input.flush();

  assert.deepEqual(gaps, [packetSize]);
  assert.equal(analyzer.time, 20);
  assert.equal(analyzer.reading?.beatRate, 28800);
  assert.ok(Math.abs(analyzer.reading.rate - 12.4) < 0.4);
});

test('direct measurement uses the sample rate and PCM from the capture packets', async () => {
  const sampleRate = 44100;
  let closed = 0;
  const description = Object.getOwnPropertyDescriptor(globalThis, 'MediaStreamTrackProcessor');
  globalThis.MediaStreamTrackProcessor = class {
    readable = new ReadableStream({
      start(controller) {
        for (let packet = 0; packet < 2; packet++) {
          controller.enqueue({
            sampleRate,
            timestamp: 100000 + Math.round(packet * 1024 / sampleRate * 1e6),
            numberOfFrames: 1024,
            copyTo(destination, options) {
              assert.deepEqual(options, { planeIndex: 0, format: 'f32-planar' });
              destination.fill(packet + 1);
            },
            close() { closed += 1; },
          });
        }
        controller.close();
      },
    });
  };
  try {
    const abort = new AbortController();
    const input = await openDirectMicrophone({}, abort.signal);
    assert.equal(input.sampleRate, sampleRate);
    await input.run((samples, firstSample) => {
      assert.equal(firstSample, 0);
      assert.deepEqual(samples, Float32Array.from({ length: 2048 }, (_, index) => index < 1024 ? 1 : 2));
    });
    assert.equal(closed, 2);
  } finally {
    if (description) Object.defineProperty(globalThis, 'MediaStreamTrackProcessor', description);
    else delete globalThis.MediaStreamTrackProcessor;
  }
});
