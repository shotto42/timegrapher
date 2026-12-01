import assert from 'node:assert/strict';
import test from 'node:test';
import { TRACE_SECONDS, WatchAnalyzer } from '../app/analyzer.mjs';
import { createWatchAudio, DEMO } from '../app/demo.mjs';

function analyze(sampleRate, audioSettings, analyzerSettings, seconds = 26) {
  const analyzer = new WatchAnalyzer(sampleRate, analyzerSettings);
  const audio = createWatchAudio(sampleRate, audioSettings);
  for (let offset = 0; offset < sampleRate * seconds; offset += 2039) analyzer.push(audio(2039));
  return analyzer;
}

function near(actual, expected, tolerance) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, `Expected ${expected} ± ${tolerance}, got ${actual}`);
}

function analyzeLiftPattern(watch, { omitMiddle = false, middlePulse, extraPulse } = {}) {
  const sampleRate = 48000;
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate, { ...watch, jitter: 0 });
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const lift = 2 * period * Math.asin(52 / (2 * watch.amplitude)) / Math.PI;
  for (let offset = 0; offset < sampleRate * 15; offset += 2039) {
    const samples = audio(2039);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate - 0.29;
      const beat = Math.round(time / period);
      const beatTime = time - beat * period - (beat % 2) * watch.beatError / 1000;
      if ((omitMiddle || middlePulse) && beatTime >= lift * 0.38 && beatTime <= lift * 0.38 + 0.0013) samples[frame] = 0;
      if (middlePulse) {
        const pulseTime = beatTime - middlePulse.fraction * lift;
        if (pulseTime >= 0 && pulseTime < 0.0013) {
          samples[frame] += middlePulse.level * Math.sin(2 * Math.PI * 4550 * pulseTime) * Math.exp(-pulseTime / 0.00021);
        }
      }
      if (!extraPulse || beatTime < lift || beatTime > 0.045) continue;
      const pulseTime = beatTime - extraPulse(beat, lift);
      if (pulseTime >= 0 && pulseTime < 0.0013) {
        samples[frame] += 0.066 * Math.sin(2 * Math.PI * 3450 * pulseTime) * Math.exp(-pulseTime / 0.00021);
      }
    }
    analyzer.push(samples);
  }
  return analyzer.reading;
}

function checkReadings(reading, expected) {
  assert.ok(reading);
  assert.equal(reading.beatRate, expected.beatRate);
  near(reading.rate, expected.rate, 0.4);
  near(reading.amplitude, expected.amplitude, 3);
  near(reading.beatError, expected.beatError, 0.08);
}

function slope(points, kind) {
  const strand = points.filter(point => point.kind === kind);
  assert.ok(strand.length > 20);
  return (strand.at(-1).phase - strand[0].phase) / (strand.at(-1).time - strand[0].time);
}

test('computes four readings and rising strands from the same PCM the demo uses', () => {
  const analyzer = analyze(48000);
  checkReadings(analyzer.reading, DEMO);
  for (const kind of [0, 1]) near(slope(analyzer.trace, kind), DEMO.rate / 86.4, 0.03);
});

test('detects a slow watch at 44.1 kHz and uses the selected lift angle', () => {
  const watch = { beatRate: 21600, rate: -18.7, amplitude: 267, beatError: 0.72, liftAngle: 51 };
  const analyzer = analyze(44100, watch, { liftAngle: watch.liftAngle });
  checkReadings(analyzer.reading, watch);
  for (const kind of [0, 1]) near(slope(analyzer.trace, kind), watch.rate / 86.4, 0.03);
  analyzer.liftAngle = 56;
  analyzer.analyze();
  near(analyzer.reading.amplitude, watch.amplitude * 56 / 51, 3);
});

test('previews audio before trigger acquisition and restarts the preview after an input gap', () => {
  const sampleRate = 48000;
  const analyzer = new WatchAnalyzer(sampleRate);
  const samples = Float32Array.from({ length: 256 }, (_, index) => Math.sin(2 * Math.PI * 5000 * index / sampleRate));
  analyzer.push(samples);
  assert.equal(analyzer.reading, null);
  assert.equal(analyzer.waveform, null);
  assert.equal(analyzer.previewWaveform.samples.length, samples.length);
  assert.ok(analyzer.previewWaveform.samples.some(sample => Math.abs(sample) > 0.2));

  const firstPreview = analyzer.previewWaveform;
  analyzer.push(samples, 1024);
  assert.notEqual(analyzer.previewWaveform, firstPreview);
  assert.deepEqual(analyzer.previewWaveform.samples, firstPreview.samples);
});

test('refreshes the continuous waveform for every complete tick and tock pair', () => {
  for (const [sampleRate, beatRate] of [[44100, 21600], [48000, 28800], [48000, 43200]]) {
    const watch = { ...DEMO, beatRate };
    const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
    const missingEvery = 11;
    const audio = createWatchAudio(sampleRate, { ...watch, missingEvery, jitter: 0.00022 });
    const analyzer = new WatchAnalyzer(sampleRate);
    let previous;
    const captured = new Set();
    while (analyzer.time < 12) {
      analyzer.push(audio(2039));
      const waveform = analyzer.waveform;
      if (!waveform || waveform === previous) continue;
      const { trigger, triggerOffset, millisecondsPerSample, tockMilliseconds, samples } = waveform;
      const time = trigger / sampleRate;
      const beat = Math.round((time - 0.29) / period);
      assert.notEqual(beat % missingEvery, 0);
      assert.notEqual((beat + 1) % missingEvery, 0);
      near(time, 0.29 + beat * period + (beat % 2) * watch.beatError / 1000, 0.0003);
      near(tockMilliseconds, period * 1000 + (beat % 2 ? -1 : 1) * watch.beatError, 0.4);
      near(triggerOffset * millisecondsPerSample, 20, millisecondsPerSample);
      const tockOffset = triggerOffset + Math.round(tockMilliseconds / millisecondsPerSample);
      const quiet = samples.subarray(0, triggerOffset - Math.round(sampleRate * 0.002));
      const quietPeak = quiet.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
      for (const start of [triggerOffset, tockOffset]) {
        const pulse = samples.subarray(start, start + Math.round(sampleRate * 0.015));
        assert.ok(pulse.some(sample => Math.abs(sample) > 10 * quietPeak));
      }
      if (previous) assert.ok(trigger > previous.trigger);
      assert.equal(captured.has(beat), false);
      captured.add(beat);
      previous = waveform;
    }
    assert.ok(captured.size > 10);
    const [first] = captured;
    for (let beat = first; 0.29 + beat * period < 11.5; beat += 2) {
      if (0.29 + beat * period < 4 || beat % missingEvery === 0 || (beat + 1) % missingEvery === 0) continue;
      assert.ok(captured.has(beat), `Skipped tick ${beat} at ${beatRate} vibrations per hour`);
    }
  }
});

test('keeps unity gain to within 0.2 dB across the passband, including its edges', () => {
  for (const sampleRate of [44100, 48000]) {
    for (const frequency of [3000, 3200, 4500, 6000, 9000, 11800, 12000]) {
      const analyzer = new WatchAnalyzer(sampleRate);
      const input = Float32Array.from({ length: sampleRate / 5 }, (_, index) =>
        0.1 * Math.sin(2 * Math.PI * frequency * index / sampleRate));
      analyzer.push(input);
      const power = samples => samples.subarray(sampleRate / 10).reduce((sum, sample) => sum + sample ** 2, 0);
      const gain = 10 * Math.log10(power(analyzer.previewWaveform.samples) / power(input));
      assert.ok(gain >= -0.001 && gain <= 0.201, `Gain at ${frequency} Hz and ${sampleRate} samples/s was ${gain} dB`);
    }
  }
});

test('rejects noise below 3 kHz and above 12 kHz in the waveform and detects the underlying beat', () => {
  const sampleRate = 48000;
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate);
  for (let offset = 0; offset < 20 * sampleRate; offset += 2039) {
    const samples = audio(2039);
    for (let i = 0; i < samples.length; i++) {
      const time = (offset + i) / sampleRate;
      samples[i] += 0.024 * Math.sin(2 * Math.PI * 1000 * time) + 0.04 * Math.sin(2 * Math.PI * 18000 * time);
    }
    analyzer.push(samples);
  }
  checkReadings(analyzer.reading, DEMO);
  const { samples, triggerOffset } = analyzer.waveform;
  const quiet = samples.subarray(triggerOffset + 0.035 * sampleRate, triggerOffset + 0.080 * sampleRate);
  const rms = Math.sqrt(quiet.reduce((power, sample) => power + sample * sample, 0) / quiet.length);
  assert.ok(rms < 0.0014, `Expected suppression of both out-of-band tones, got RMS ${rms}`);

  analyzer.push(Float32Array.of(1));
  assert.equal(analyzer.input.blockPeak, 1);
  assert.equal(analyzer.input.clipped, true);
});

test('keeps the latest beats near zero as the trace fills and scrolls', () => {
  const sampleRate = 48000;
  for (const rate of [15, -15]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const audio = createWatchAudio(sampleRate, { rate });
    for (const seconds of [6, 12, 23, 25, 32]) {
      while (analyzer.time < seconds) analyzer.push(audio(2048));
      const tick = analyzer.trace.findLast(point => point.kind === 0);
      const tock = analyzer.trace.findLast(point => point.kind === 1);
      assert.ok(tick && tock);
      near((tick.phase + tock.phase) / 2, 0, 0.12);
    }
  }
});

test('reveals individual trace beats and counts the full 24-second display window', () => {
  const sampleRate = 48000;
  const blockSize = 2048;
  for (const [beatRate, missingEvery] of [[21600, 0], [25200, 0], [28800, 0], [43200, 0], [25200, 11]]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const audio = createWatchAudio(sampleRate, { beatRate, missingEvery });
    const expected = beatRate * TRACE_SECONDS / 3600 * (missingEvery ? 1 - 1 / missingEvery : 1);
    let previousTime;
    for (let offset = 0; offset < sampleRate * 28; offset += blockSize) {
      analyzer.push(audio(blockSize));
      const detected = analyzer.displayedTrace.filter(point => point.kind < 2);
      if (previousTime !== undefined) {
        assert.ok(detected.filter(point => point.time > previousTime).length <= 1, `Batched trace dots at ${beatRate} vph`);
      }
      previousTime = detected.at(-1)?.time;
      // The demo starts with 290 ms of ambient audio before the first beat.
      if (analyzer.traceEnd >= TRACE_SECONDS + 0.3) near(detected.length, expected, missingEvery ? 2 : 1);
    }
  }
});

test('rejects hum and stray transients while retaining quiet ticks and skipping missed beats', () => {
  const watch = { beatRate: 28800, rate: 17, amplitude: 270, beatError: 0.65 };
  const analyzer = analyze(48000, { ...watch, noise: 0.004, hum: 0.20, missingEvery: 11, interference: true });
  checkReadings(analyzer.reading, watch);
  assert.ok(analyzer.trace.some(point => point.kind === 2));
});

test('resolves timing from very low-level PCM', () => {
  const { reading } = analyze(48000, { tickLevel: 0.000012, noise: 0.0000006, hum: 0.0000015 }, {}, 12);
  assert.equal(reading?.beatRate, DEMO.beatRate);
  near(reading.rate, DEMO.rate, 0.4);
  near(reading.beatError, DEMO.beatError, 0.08);
});

test('keeps timing through ringing clicks and withholds amplitude for a single pulse', () => {
  const watch = { beatRate: 21600, rate: 7, beatError: 0.48 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  for (const sampleRate of [44100, 48000]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const duration = 0.018;
    let seed = 8;
    for (let offset = 0; offset < sampleRate * 12; offset += 2048) {
      const samples = new Float32Array(2048);
      for (let frame = 0; frame < samples.length; frame++) {
        const time = (offset + frame) / sampleRate - 0.25;
        const beat = Math.floor(time / period);
        const age = time - beat * period - beat % 2 * watch.beatError / 1000;
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        samples[frame] = (seed / 2 ** 31 - 1) * 0.002;
        if (beat < 0 || age < 0 || age >= duration) continue;
        const envelope = Math.exp(-age / 0.05) * Math.min(1, (duration - age) / 0.001);
        samples[frame] += 0.13 * envelope * Math.sin(2 * Math.PI * 3450 * age);
      }
      analyzer.push(samples);
    }
    const { reading } = analyzer;
    assert.equal(reading?.beatRate, watch.beatRate);
    near(reading.rate, watch.rate, 0.15);
    near(reading.beatError, watch.beatError, 0.03);
    assert.equal(reading.amplitude, null);
  }
});

test('isolates faint high-frequency ticks from louder, irregular room sounds', () => {
  const watch = { beatRate: 25200, rate: 7.2, beatError: 0.55 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const tickDuration = 0.0012;
  const pulseTone = (time, duration, frequency) => time >= 0 && time < duration
    ? Math.sin(2 * Math.PI * frequency * time) * Math.sin(Math.PI * time / duration) ** 2
    : 0;

  for (const sampleRate of [44100, 48000]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const noiseOnly = new WatchAnalyzer(sampleRate);
    const audio = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.00018, hum: 0.035 });
    let beat = 0;
    let tick = 0.17;
    let interference = -1;
    let nextInterference = 0.25;
    let seed = 707;

    for (let block = 0; block < sampleRate * 12; block += 2048) {
      const background = audio(2048);
      const samples = new Float32Array(background.length);
      for (let frame = 0; frame < samples.length; frame++) {
        const time = (block + frame) / sampleRate;
        if (time >= tick + tickDuration) {
          beat += 1;
          tick = 0.17 + beat * period + (beat % 2) * watch.beatError / 1000;
        }
        if (time >= nextInterference) {
          interference = nextInterference;
          seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
          nextInterference += 0.032 + 0.087 * seed / 4294967296;
        }
        background[frame] += 0.013 * pulseTone(time - interference, 0.003, 1800);
        samples[frame] = background[frame] + 0.0007 * pulseTone(time - tick, tickDuration, 9400);
      }
      analyzer.push(samples);
      noiseOnly.push(background);
      assert.equal(noiseOnly.reading, null);
    }

    assert.equal(analyzer.reading?.beatRate, watch.beatRate);
    assert.equal(analyzer.reading.holding, false);
    assert.equal(analyzer.reading.amplitude, null);
    near(analyzer.reading.rate, watch.rate, 0.65);
    near(analyzer.reading.beatError, watch.beatError, 0.08);
  }
});

test('retains an established beat through missed ticks, interference and a short gap', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 18000, rate: 16.5, beatError: 0.6, amplitude: 270 };
  const audio = createWatchAudio(sampleRate, { ...watch, noise: 0, hum: 0 });
  const background = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.0022, hum: 0.03, interference: true });
  const analyzer = new WatchAnalyzer(sampleRate);
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  let held = false;

  for (let offset = 0; offset < sampleRate * 25; offset += 602) {
    const samples = audio(602);
    const elapsed = offset / sampleRate;
    if (elapsed >= 9 && elapsed < 20) {
      const noise = background(samples.length);
      for (let frame = 0; frame < samples.length; frame++) {
        const index = Math.round(((offset + frame) / sampleRate - 0.29) / period);
        const missing = index % 5 === 0 || index % 5 === 2;
        samples[frame] = (missing ? 0 : samples[frame]) + noise[frame];
      }
    }
    if (elapsed >= 20 && elapsed < 20.98) samples.fill(0);

    analyzer.push(samples);
    if (elapsed >= 8) assert.equal(analyzer.reading?.beatRate, watch.beatRate, `Lost the beat at ${elapsed.toFixed(2)} s`);
    if (analyzer.reading?.holding) held = true;
  }

  assert.equal(held, true);
  assert.equal(analyzer.reading.holding, false);
  near(analyzer.reading.rate, watch.rate, 0.65);
});

test('withholds amplitude when there are no identifiable lift pulses', () => {
  const { reading } = analyze(48000, { pulseCount: 1 });
  assert.equal(reading.beatRate, DEMO.beatRate);
  assert.equal(reading.amplitude, null);
  near(reading.rate, DEMO.rate, 0.4);
});

test('relearns startup templates and recovers weak ticks and tocks at their measured arrivals', () => {
  const watch = { ...DEMO, rate: -7.3 };
  const period = 3600 / watch.beatRate / (1 + watch.rate / 86400);
  const first = 0.29;
  const fadeAt = 8;
  const omitted = beat => beat % 9 === 0;
  const weak = beat => beat % 4 < 2;
  const onset = (beat, quiet) => first + beat * period + (beat % 2) * watch.beatError / 1000
    + (quiet ? (beat % 2 ? -0.00039 : 0.00039) : 0);

  for (const sampleRate of [44100, 48000]) {
    const room = createWatchAudio(sampleRate, { noise: 0.004, pulseCount: 0 });
    const analyzer = new WatchAnalyzer(sampleRate);
    const baseline = new WatchAnalyzer(sampleRate);
    baseline.recoverTraceBeats = () => [];

    for (let offset = 0; offset < 20 * sampleRate; offset += 997) {
      const samples = room(997);
      for (let index = 0; index < samples.length; index++) {
        const time = (offset + index) / sampleRate;
        const beat = Math.round((time - first) / period);
        if (beat < 0 || (time >= fadeAt && omitted(beat))) continue;
        const quiet = time >= fadeAt && weak(beat);
        const age = time - onset(beat, quiet);
        if (age < 0 || age >= 0.00145) continue;
        // An early change in the sound must not leave either strand stuck on its first clips.
        const initialShape = time >= 1.9 && time < 2.42;
        const frequency = initialShape ? 9800 : beat % 2 ? 5200 : 6800;
        const level = quiet ? 0.00363 : 0.033;
        samples[index] += level * Math.sin(2 * Math.PI * frequency * age) * Math.exp(-age / 0.00055);
      }
      baseline.push(samples);
      analyzer.push(samples);
    }

    const original = new Set(baseline.trace.filter(point => point.kind < 2).map(point => point.time));
    const points = analyzer.trace.filter(point => point.kind < 2 && point.time > fadeAt + 0.1);
    const recovered = [0, 0];
    const slots = new Set();
    for (const point of points) {
      const beat = Math.round((point.time - first) / period);
      assert.equal(omitted(beat), false);
      assert.equal(slots.has(beat), false);
      slots.add(beat);
      if (original.has(point.time)) continue;
      assert.equal(weak(beat), true);
      near(point.time, onset(beat, true), 0.00033);
      if (Math.abs(point.time - onset(beat, true)) < 0.00016) recovered[beat % 2]++;
    }
    assert.ok(recovered.every(count => count >= 4), `Recovered ${recovered.join(' and ')} at ${sampleRate} Hz`);
    assert.deepEqual(analyzer.reading, baseline.reading);
    near(analyzer.reading.rate, watch.rate, 0.2);
    near(analyzer.reading.beatError, watch.beatError, 0.04);
    assert.equal(analyzer.reading.amplitude, null);
  }
});

test('keeps the original tick and tock when one side fades and returns', () => {
  const sampleRate = 44100;
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate, { hum: 0, noise: 0, jitter: 0 });
  const room = createWatchAudio(sampleRate, { pulseCount: 0 });
  const period = (3600 / DEMO.beatRate) / (1 + DEMO.rate / 86400);
  let evenKind;
  const returnsAt = 46;
  for (let offset = 0; offset < (returnsAt + 6) * sampleRate; offset += 2039) {
    const samples = audio(2039);
    const background = room(samples.length);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate;
      const beat = Math.round((time - 0.29) / period);
      if (time >= 8 && time < returnsAt && beat % 2 === 1) samples[frame] = 0;
      samples[frame] += background[frame];
    }
    analyzer.push(samples);
    if (analyzer.time < 7) continue;
    assert.equal(analyzer.reading?.beatRate, DEMO.beatRate, `Lost cadence at ${analyzer.time} s`);
    assert.equal(analyzer.reading.holding, false);
    near(analyzer.reading.amplitude, DEMO.amplitude, 3);
    if (analyzer.time > 40 && analyzer.time < returnsAt) assert.equal(analyzer.reading.beatError, null);
    for (const point of analyzer.trace.filter(point => point.kind < 2)) {
      const beat = Math.round((point.time - 0.29) / period);
      evenKind ??= point.kind ^ (beat % 2);
      assert.equal(point.kind, evenKind ^ (beat % 2));
      assert.ok(point.time < 8 || point.time >= returnsAt || beat % 2 === 0);
    }
  }
  checkReadings(analyzer.reading, DEMO);
});

test('preserves plotted beats and their colors when the timed click changes', () => {
  const sampleRate = 48000;
  const watch = { ...DEMO, beatRate: 25200, amplitude: 251, jitter: 0, hum: 0, noise: 0 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const lift = 2 * period * Math.asin(watch.liftAngle / (2 * watch.amplitude)) / Math.PI;

  for (const fading of [false, true]) {
    const analyzer = new WatchAnalyzer(sampleRate, { beatRate: watch.beatRate });
    const audio = createWatchAudio(sampleRate, watch);
    const room = createWatchAudio(sampleRate, { pulseCount: 0 });
    const changeAt = fading ? 25 : 18;
    const unlockLevel = fading ? 0.15 : 0.2;
    let original;
    for (let offset = 0; offset < 31 * sampleRate; offset += 2048) {
      const samples = audio(2048);
      const background = room(2048);
      for (let frame = 0; frame < samples.length; frame++) {
        const time = (offset + frame) / sampleRate - 0.29;
        const beat = Math.round(time / period);
        const age = time - beat * period - (beat % 2) * watch.beatError / 1000;
        if (age < 0.0014) samples[frame] *= (time < changeAt) === fading ? unlockLevel : 0;
        else if (age < lift - 0.0001 && beat % 2 === 0) samples[frame] = 0;
        samples[frame] += background[frame];
      }
      analyzer.push(samples);
      if (!original && analyzer.time >= 17) {
        assert.equal(analyzer.reading?.impactTiming, !fading);
        original = analyzer.trace.filter(point => point.kind < 2);
      }
    }

    assert.equal(analyzer.reading?.impactTiming, fading);
    const trace = new Map(analyzer.trace.map(point => [point.time, point.kind]));
    const stillVisible = original.filter(point => point.time >= analyzer.time - TRACE_SECONDS);
    assert.ok(stillVisible.length > 50);
    for (const point of stillVisible) assert.equal(trace.get(point.time), point.kind);
    const slot = point => Math.round((point.time - 0.29) / period);
    const first = original[0];
    const color = first.kind ^ (slot(first) % 2);
    const newest = analyzer.trace.filter(point => point.kind < 2 && point.time > 28);
    assert.ok(newest.length > 15);
    for (const point of newest) assert.equal(point.kind, color ^ (slot(point) % 2));
    for (const kind of [0, 1]) near(slope(analyzer.trace, kind), watch.rate / 86.4, 0.04);
  }
});

test('uses the synchronized unlocking pulse for amplitude when earlier clicks enter its group', () => {
  const sampleRate = 48000;
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate, { jitter: 0 });
  const period = (3600 / DEMO.beatRate) / (1 + DEMO.rate / 86400);
  for (let offset = 0; offset < 24 * sampleRate; offset += 2039) {
    const samples = audio(2039);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate;
      if (time < 8) continue;
      const beat = Math.round((time - 0.29) / period);
      const onset = 0.29 + beat * period + (beat % 2) * DEMO.beatError / 1000;
      const click = time - onset + 0.010 + (beat * 7 % 13) * 0.0013;
      if (click >= 0 && click < 0.0013) samples[frame] += 0.04 * Math.sin(2 * Math.PI * 3100 * click) * Math.exp(-click / 0.00021);
    }
    analyzer.push(samples);
    if (analyzer.time >= 7) checkReadings(analyzer.reading, DEMO);
  }
});

test('plots the same impact on both strands when only one side has audible pre-clicks', () => {
  const sampleRate = 48000;
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate, { jitter: 0, noise: 0, hum: 0 });
  const room = createWatchAudio(sampleRate, { pulseCount: 0 });
  const period = (3600 / DEMO.beatRate) / (1 + DEMO.rate / 86400);
  const lift = 2 * period * Math.asin(DEMO.liftAngle / (2 * DEMO.amplitude)) / Math.PI;
  const seen = new Map();
  for (let offset = 0; offset < sampleRate * 18; offset += 2048) {
    const samples = audio(2048);
    const background = room(samples.length);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate - 0.29;
      const beat = Math.round(time / period);
      const local = time - beat * period;
      if (beat % 2 === 0 && local >= 0 && local < lift) samples[frame] = 0;
      samples[frame] += background[frame];
    }
    analyzer.push(samples);
    for (const point of analyzer.trace) {
      if (seen.has(point.time)) assert.equal(point.kind, seen.get(point.time));
      seen.set(point.time, point.kind);
    }
  }
  near(analyzer.reading.beatError, DEMO.beatError, 0.15);
  const beats = analyzer.trace.filter(point => point.kind < 2);
  assert.ok(beats.length > 130);
  for (const [i, point] of beats.entries()) {
    const index = Math.round((point.time - 0.29) / period);
    const expected = 0.29 + index * period + (index % 2) * DEMO.beatError / 1000 + lift;
    near(point.time, expected, 0.00035);
    if (i) assert.notEqual(point.kind, beats[i - 1].kind);
  }
});

test('tracks a watch running two percent fast with timing jitter and missing beats', () => {
  const sampleRate = 44100;
  const watch = { beatRate: 25200, rate: 1728, beatError: 11, jitter: 0.014, missingEvery: 9 };
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate, watch);
  for (let offset = 0; offset < sampleRate * 24; offset += 2039) {
    analyzer.push(audio(2039));
    if (analyzer.time > 7) {
      assert.equal(analyzer.reading?.beatRate, watch.beatRate);
      assert.equal(analyzer.reading.holding, false);
    }
  }
  near(analyzer.reading.rate, watch.rate, 30);
  near(analyzer.reading.beatError, watch.beatError, 1.5);
});

test('measures amplitude despite extra impulse sounds inside each beat', () => {
  const watch = { beatRate: 18000, rate: -7, amplitude: 255, beatError: 0.75 };
  checkReadings(analyzeLiftPattern(watch, { extraPulse: beat => 0.019 + (beat * 7 % 17) * 0.0011 }), watch);
});

test('uses recurring unlocking and locking pulses when the intervening sound is missing', () => {
  checkReadings(analyzeLiftPattern(DEMO, { omitMiddle: true }), DEMO);
});

test('measures amplitude to the locking pulse when the middle impulse is louder', () => {
  const watch = { ...DEMO, beatRate: 21600, amplitude: 240 };
  checkReadings(analyzeLiftPattern(watch, { middlePulse: { fraction: 0.73, level: 0.08 } }), watch);
});

test('resolves a faint unlocking click and follows both impacts across an input-clock jump', () => {
  const sampleRate = 48000;
  const watch = { ...DEMO, beatRate: 21600, amplitude: 251 };
  const analyzer = new WatchAnalyzer(sampleRate);
  const audio = createWatchAudio(sampleRate, { ...watch, jitter: 0, hum: 0, noise: 0 });
  const room = createWatchAudio(sampleRate, { pulseCount: 0 });
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const lift = 2 * period / Math.PI * Math.asin(watch.liftAngle / (2 * watch.amplitude));
  const blockSize = 2048;
  const jumpAt = blockSize * Math.ceil(13 * sampleRate / blockSize);
  for (let offset = 0; offset < 26 * sampleRate; offset += blockSize) {
    const samples = audio(blockSize);
    const background = room(blockSize);
    for (let frame = 0; frame < blockSize; frame++) {
      const time = (offset + frame) / sampleRate - 0.29;
      const beat = Math.round(time / period);
      const phase = time - beat * period - (beat % 2) * watch.beatError / 1000;
      if (phase < 0.0014) samples[frame] *= 0.095;
      else if (phase < lift && beat % 2 === 0) samples[frame] = 0;
      samples[frame] += background[frame];
    }
    if (offset === jumpAt) analyzer.push(new Float32Array(sampleRate * 0.01));
    analyzer.push(samples);
    // Allow time for the first fit and for the newly shifted impacts to recur.
    if (analyzer.time < 6 || (offset >= jumpAt && analyzer.time < 18)) continue;
    assert.equal(analyzer.reading?.beatRate, watch.beatRate);
    assert.equal(analyzer.reading.holding, false);
    near(analyzer.reading.beatError, watch.beatError, 0.08);
    near(analyzer.reading.rate, watch.rate, 0.65);
    near(analyzer.reading.amplitude, watch.amplitude, 6);
  }
  const clipped = audio(blockSize);
  clipped[0] = 1;
  analyzer.push(clipped);
  analyzer.analyze();
  assert.equal(analyzer.reading.amplitude, null);
});

test('preserves the full-cycle rate as quiet first pulses become clearly audible', () => {
  const sampleRate = 48000;
  const beatRate = 21600;
  const rate = 6;
  const period = 3600 / beatRate / (1 + rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.0019, hum: 0.003 });
  const pulse = (age, frequency, level, decay, attack = 0) => {
    if (age < 0 || age > 0.004) return 0;
    const rise = attack ? Math.min(age / attack, 1) : 1;
    return level * rise * Math.sin(2 * Math.PI * frequency * age) * Math.exp(-age / decay);
  };
  let initialLock;
  for (let offset = 0; offset < 31 * sampleRate; offset += 997) {
    const samples = room(997);
    for (let i = 0; i < samples.length; i++) {
      const time = (offset + i) / sampleRate;
      const beat = Math.round((time - 0.29) / period);
      if (beat < 0) continue;
      const age = time - 0.29 - beat * period - beat % 2 * 0.0004;
      const ramp = Math.max(0, Math.min(1, (time - 20) / 16));
      samples[i] += pulse(age, beat % 2 ? 5200 : 3300, 0.004 + 0.03 * ramp, 0.0005, 0.001 * (1 - ramp))
        + pulse(age - 0.0046, 4200, 0.028, 0.0003) + pulse(age - 0.01124, 4500, 0.068, 0.001);
    }

    analyzer.push(samples);
    if (analyzer.time < 18) continue;
    initialLock ??= analyzer.lock?.since;
    assert.equal(analyzer.reading?.beatRate, beatRate);
    near(analyzer.reading.rate, rate, 1);
    assert.equal(analyzer.lock.since, initialLock);
  }
  assert.ok(analyzer.unlockFit);
});

test('acquires a faint first pulse at startup even when a louder impact is close', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 2, beatError: 0.5 };
  const period = 3600 / watch.beatRate / (1 + watch.rate / 86400);
  const arrival = beat => 0.29 + beat * period + beat % 2 * watch.beatError / 1000;
  const pulse = (age, level, decay) => age >= 0 && age < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * age) * Math.exp(-age / decay) : 0;

  for (const separation of [0.0018, 0.011]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
    let firstCapture;

    for (let offset = 0; offset < 14 * sampleRate; offset += 2048) {
      const samples = room(2048);
      for (let index = 0; index < samples.length; index++) {
        const time = (offset + index) / sampleRate;
        const beat = Math.floor((time - 0.29 + 0.003) / period);
        if (beat < 0) continue;
        const age = time - arrival(beat);
        const impact = age - (separation + time * 0.000035 - beat % 2 * 0.00027);
        samples[index] += pulse(age, 0.005, 0.00032) + pulse(impact, 0.06, 0.00021);
      }
      analyzer.push(samples);
      if (firstCapture || !analyzer.waveform) continue;
      firstCapture = analyzer.waveform;
      const trigger = firstCapture.trigger / sampleRate;
      near(trigger, arrival(Math.round((trigger - 0.29) / period)), 0.00055);
      assert.ok(analyzer.time < 4);
      assert.equal(analyzer.reading.timingSettling, true);
    }

    assert.ok(firstCapture);
    assert.equal(analyzer.reading.timingSettling, false);
    near(analyzer.reading.rate, watch.rate, 0.5);
    near(analyzer.reading.beatError, watch.beatError, 0.08);
  }
});

test('times the first tick and tock when their much louder second pulses are about a millisecond away', () => {
  const period = 3600 / 25200 / (1 + 2 / 86400);
  const arrival = beat => 0.29 + beat * period + beat % 2 * 0.0005;
  const pulse = (age, level, decay) => age >= 0 && age < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * age) * Math.exp(-age / decay) : 0;
  for (const [sampleRate, separation] of [[44100, 0.0013], [48000, 0.0013], [48000, 0.001]]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
    let captures = 0;
    let measured = 0;
    for (let offset = 0; offset < 12 * sampleRate; offset += 2048) {
      const samples = room(2048);
      for (let i = 0; i < samples.length; i++) {
        const time = (offset + i) / sampleRate;
        const beat = Math.round((time - 0.29) / period);
        if (beat < 0) continue;
        const age = time - arrival(beat);
        const gap = separation + beat % 2 * 0.00017 + Math.sin(beat) * 0.00006;
        samples[i] += pulse(age, 0.005, 0.00025) + pulse(age - gap, 0.06, 0.00021);
      }
      const previous = analyzer.waveform;
      analyzer.push(samples);
      const wave = analyzer.waveform;
      if (!wave || wave === previous) continue;
      // At 1 ms the two sounds can merge during startup. Check each pair after acquisition.
      if (separation === 0.001 && analyzer.time < 4.5) continue;
      const tick = wave.trigger / sampleRate;
      const beat = Math.round((tick - 0.29) / period);
      near(tick, arrival(beat), 0.00045);
      near(tick + wave.tockMilliseconds / 1000, arrival(beat + 1), 0.00045);
      measured += Number(wave.tickSource === 'measured') + Number(wave.tockSource === 'measured');
      captures++;
    }
    assert.ok(captures >= (separation === 0.001 ? 25 : 30));
    assert.ok(measured >= captures * 2 * 0.9);
    assert.ok(analyzer.unlockFit.clean.length >= 55);
    for (const point of analyzer.unlockFit.clean) {
      near(point.time, arrival(Math.round((point.time - 0.29) / period)), 0.0005);
    }
    near(analyzer.reading.beatError, 0.5, 0.08);
  }
});

test('times the small first peak of tick and tock at startup and after it becomes audible', () => {
  const period = 3600 / 25200 / (1 + 4 / 86400);
  const arrival = beat => 0.29 + beat * period + beat % 2 * 0.00055;
  const pulse = (age, level) => age >= 0 && age < 0.0013
    ? level * Math.sin(2 * Math.PI * 4200 * age) * Math.exp(-age / 0.00022) : 0;

  const closePair = { middle: [0.00105, 0.0018], last: [0.010, 0.010] };
  for (const { sampleRate, firstAudibleAt, tickAudibleAt = firstAudibleAt, middle, last, middleLevel = 0.035 } of [
    { sampleRate: 44100, firstAudibleAt: 0, ...closePair },
    { sampleRate: 48000, firstAudibleAt: 10, ...closePair },
    { sampleRate: 48000, firstAudibleAt: 7, tickAudibleAt: 0, ...closePair },
    { sampleRate: 48000, firstAudibleAt: 0, middle: [0.0036, 0.0042], last: [0.009, 0.013], middleLevel: 0.004 },
  ]) {
    const analyzer = new WatchAnalyzer(sampleRate);
    const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.0025 });
    let pairs = 0;
    let measured = 0;
    let middlePairs = 0;
    while (analyzer.time < firstAudibleAt + 14) {
      const start = analyzer.sample;
      const samples = room(997);
      for (let i = 0; i < samples.length; i++) {
        const time = (start + i) / sampleRate;
        const beat = Math.round((time - 0.29) / period);
        if (beat < 0) continue;
        const onset = arrival(beat);
        const age = time - onset;
        if (onset >= (beat % 2 ? firstAudibleAt : tickAudibleAt)) samples[i] += pulse(age, 0.005);
        samples[i] += pulse(age - middle[beat % 2], middleLevel) + pulse(age - last[beat % 2], 0.065);
      }
      const previous = analyzer.waveform;
      analyzer.push(samples);
      const wave = analyzer.waveform;
      if (!wave || wave === previous) continue;
      const tick = wave.trigger / sampleRate;
      const beat = Math.round((tick - 0.29) / period);
      const before = tick < firstAudibleAt;
      if (before && tickAudibleAt !== firstAudibleAt) continue;
      if (firstAudibleAt && !before && tick < firstAudibleAt + 5) continue;
      near(tick, arrival(beat) + (before ? middle[beat % 2] : 0), 0.00035);
      near(tick + wave.tockMilliseconds / 1000, arrival(beat + 1) + (before ? middle[(beat + 1) % 2] : 0), 0.00035);
      if (before) middlePairs++;
      else {
        pairs++;
        measured += Number(wave.tickSource === 'measured') + Number(wave.tockSource === 'measured');
        if (analyzer.reading.timingSettling) near(analyzer.reading.beatError, 0.55, 0.15);
      }
    }

    assert.ok(pairs >= 25);
    assert.ok(measured >= 2 * pairs * 0.9);
    if (firstAudibleAt && tickAudibleAt === firstAudibleAt) assert.ok(middlePairs >= 16);
    const beats = analyzer.trace.filter(point => point.kind < 2 && point.time > firstAudibleAt + 5);
    assert.ok(beats.length >= 50);
    for (const point of beats) near(point.time, arrival(Math.round((point.time - 0.29) / period)), 0.00035);
    near(analyzer.reading.rate, 4, 0.5);
    near(analyzer.reading.beatError, 0.55, 0.08);
    if (last[0] === last[1]) near(analyzer.reading.amplitude, 26 / Math.sin(Math.PI * last[0] / (2 * period)), 3);
  }
});

test('finds the weak first tock when the initial cadence mixes first and second pulses', () => {
  const sampleRate = 48000;
  const beatRate = 21600;
  const rate = 6;
  const period = 3600 / beatRate / (1 + rate / 86400);
  const lift = 0.01123;
  const arrival = beat => 0.29 + beat * period + beat % 2 * 0.0004;
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.0034 });
  const pulse = (age, frequency, level, decay = 0.00022) => age >= 0 && age < 0.005
    ? level * Math.sin(2 * Math.PI * frequency * age) * Math.exp(-age / decay) : 0;
  let captures = 0;
  while (analyzer.time < 16) {
    const start = analyzer.sample;
    const samples = room(997);
    for (let i = 0; i < samples.length; i++) {
      const time = (start + i) / sampleRate;
      const beat = Math.round((time - 0.29) / period);
      if (beat < 0) continue;
      const age = time - arrival(beat);
      const tock = beat % 2 === 1;
      samples[i] += pulse(age, 4200, tock ? 0.005 : 0.056, tock ? 0.00033 : 0.00022)
        + pulse(age - 0.0048, 4750, tock ? 0.070 : 0.025) + pulse(age - lift, 3900, 0.020);
    }

    const previous = analyzer.waveform;
    analyzer.push(samples);
    const wave = analyzer.waveform;
    if (analyzer.time < 6 || !wave || wave === previous) continue;
    const tick = wave.trigger / sampleRate;
    const beat = Math.round((tick - 0.29) / period);
    near(tick, arrival(beat), 0.00035);
    near(tick + wave.tockMilliseconds / 1000, arrival(beat + 1), 0.0004);
    captures++;
  }

  assert.ok(captures >= 25);
  assert.equal(analyzer.reading.beatRate, beatRate);
  assert.equal(analyzer.reading.impactTiming, false);
  near(analyzer.reading.rate, rate, 0.5);
  near(analyzer.reading.beatError, 0.4, 0.08);
  near(analyzer.reading.amplitude, 26 / Math.sin(Math.PI * lift / (2 * period)), 4);
});

test('preserves first-pulse timing when the tracked impact changes on one side', () => {
  const sampleRate = 48000;
  const period = 3600 / 21600 / (1 + 6 / 86400);
  const arrival = beat => 0.29 + beat * period + beat % 2 * 0.0004;
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const pulse = (age, frequency, level, decay = 0.00022) => age >= 0 && age < 0.005
    ? level * Math.sin(2 * Math.PI * frequency * age) * Math.exp(-age / decay) : 0;
  let impactMoved = false;
  while (analyzer.time < 22) {
    const start = analyzer.sample;
    const samples = room(997);
    for (let i = 0; i < samples.length; i++) {
      const time = (start + i) / sampleRate;
      const beat = Math.round((time - 0.29) / period);
      if (beat < 0) continue;
      const onset = arrival(beat);
      const age = time - onset;
      samples[i] += pulse(age, 3450, 0.005, 0.00032) + pulse(age - 0.0047, 3450, 0.06);
      if (beat % 2 && onset >= 10) samples[i] += pulse(age - 0.01123, 4000, 0.055);
    }

    const previous = analyzer.waveform;
    analyzer.push(samples);
    if (analyzer.time < 9) continue;
    assert.ok(analyzer.unlockFit);
    assert.equal(analyzer.reading?.impactTiming, false);
    near(analyzer.reading.beatError, 0.4, 0.1);
    impactMoved ||= Math.abs(analyzer.lock.offsets[0] - analyzer.lock.offsets[1]) > 0.004;
    const wave = analyzer.waveform;
    if (!wave || wave === previous) continue;
    const tick = wave.trigger / sampleRate;
    const beat = Math.round((tick - 0.29) / period);
    near(tick, arrival(beat), 0.0004);
    near(tick + wave.tockMilliseconds / 1000, arrival(beat + 1), 0.0004);
  }
  assert.ok(impactMoved);
});

test('fills missing unlocking clicks from aligned impacts and preserves off-grid outliers', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 2, beatError: 0.5 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const background = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const offGrid = beat => beat >= 40 && beat % 23 === 8;
  const impactOnly = beat => beat >= 90 && beat % 7 === 2 && !offGrid(beat);
  const pulse = (time, level, decay) => time >= 0 && time < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * time) * Math.exp(-time / decay) : 0;
  let lastWaveform;
  const capturedWithoutUnlock = [];

  for (let offset = 0; offset < 26 * sampleRate; offset += 2048) {
    const samples = background(2048);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate;
      const beat = Math.floor((time - 0.29 + 0.003) / period);
      if (beat < 0) continue;
      const onset = time - 0.29 - beat * period - beat % 2 * watch.beatError / 1000 - (offGrid(beat) ? 0.0014 : 0);
      // The louder locking sound drifts and has unequal delays on the two strands.
      const impact = onset - (0.011 + time * 0.00008 - beat % 2 * 0.0005);
      samples[frame] += (impactOnly(beat) ? 0 : pulse(onset, 0.007, 0.00032)) + pulse(impact, 0.06, 0.00021);
    }
    analyzer.push(samples);
    const waveform = analyzer.waveform;
    if (!waveform || waveform === lastWaveform) continue;
    lastWaveform = waveform;
    const trigger = waveform.trigger / sampleRate;
    if (trigger < 14 || !analyzer.unlockFit) continue;
    const tick = Math.round((trigger - 0.29) / period);
    if (offGrid(tick) || offGrid(tick + 1)) continue;
    near(trigger, 0.29 + tick * period + tick % 2 * watch.beatError / 1000, 0.00065);
    near(waveform.tockMilliseconds, period * 1000 + (tick % 2 ? -1 : 1) * watch.beatError, 0.65);
    if (impactOnly(tick) || impactOnly(tick + 1)) capturedWithoutUnlock.push(tick);
  }

  assert.equal(analyzer.reading?.beatRate, watch.beatRate);
  near(analyzer.reading.rate, watch.rate, 0.7);
  near(analyzer.reading.beatError, watch.beatError, 0.08);
  const displaced = analyzer.trace.filter(point => offGrid(Math.round((point.time - 0.29) / period)));
  assert.ok(displaced.length >= 5);
  assert.ok(displaced.every(point => point.kind === 2));
  const withoutUnlock = analyzer.trace.filter(point => impactOnly(Math.round((point.time - 0.29) / period)));
  assert.ok(withoutUnlock.length >= 10);
  assert.ok(withoutUnlock.filter(point => point.kind < 2).length >= withoutUnlock.length * 0.75);
  assert.ok(capturedWithoutUnlock.length >= 8);
  assert.ok(analyzer.trace.filter(point => point.kind < 2).length >= 150);
});

test('keeps the first-pulse reference through a brief fade and revalidates it when both strands return', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 2, beatError: 0.5 };
  const period = 3600 / watch.beatRate / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const arrival = beat => 0.29 + beat * period + beat % 2 * watch.beatError / 1000;
  const pulse = (time, level, decay) => time >= 0 && time < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * time) * Math.exp(-time / decay) : 0;
  let gracePeriodUsed = false;
  let previous;

  for (let offset = 0; offset < 22 * sampleRate; offset += 2048) {
    const samples = room(2048);
    for (let index = 0; index < samples.length; index++) {
      const time = (offset + index) / sampleRate;
      const beat = Math.floor((time - 0.29 + 0.003) / period);
      if (beat < 0) continue;
      const onset = arrival(beat);
      const age = time - onset;
      if (onset < 14 || onset >= 16.6) samples[index] += pulse(age, 0.007, 0.00032);
      const impact = age - (0.011 + time * 0.00008 - beat % 2 * 0.0005);
      samples[index] += pulse(impact, 0.06, 0.00021);
    }
    analyzer.push(samples);
    if (analyzer.time < 13) continue;
    assert.equal(analyzer.reading?.impactTiming, false);
    gracePeriodUsed ||= analyzer.unlockLostAt != null;
    if (!analyzer.waveform || analyzer.waveform === previous) continue;
    previous = analyzer.waveform;
    const trigger = previous.trigger / sampleRate;
    near(trigger, arrival(Math.round((trigger - 0.29) / period)), 0.0007);
  }

  assert.ok(gracePeriodUsed);
  assert.equal(analyzer.unlockLostAt, null);
  near(analyzer.reading.rate, watch.rate, 0.7);
  near(analyzer.reading.beatError, watch.beatError, 0.08);
});

test('keeps the scope updating when the first pulse is missing and the impact offset is unstable', () => {
  const sampleRate = 48000;
  const period = 3600 / 25200 / (1 + 2 / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const arrival = beat => 0.29 + beat * period + beat % 2 * 0.0005;
  const pulse = (age, level, decay) => age >= 0 && age < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * age) * Math.exp(-age / decay) : 0;
  let previous;
  let slot;
  let captures = 0;
  let estimates = 0;

  for (let offset = 0; offset < 25 * sampleRate; offset += 997) {
    const samples = room(997);
    for (let index = 0; index < samples.length; index++) {
      const time = (offset + index) / sampleRate;
      const beat = Math.floor((time - 0.29 + 0.003) / period);
      if (beat < 0) continue;
      const age = time - arrival(beat);
      const jitter = time > 12 ? (beat % 4 < 2 ? 0.00055 : -0.00055) : 0;
      const impact = age - (0.011 + time * 0.00008 - beat % 2 * 0.0005 + jitter);
      samples[index] += pulse(impact, 0.06, 0.00021);
      if (time <= 12 || beat % 7 !== 2) samples[index] += pulse(age, 0.007, 0.00032);
    }
    analyzer.push(samples);
    const waveform = analyzer.waveform;
    if (!waveform || waveform === previous) continue;
    previous = waveform;
    const trigger = waveform.trigger / sampleRate;
    if (trigger < 14 || trigger >= 24) continue;
    if (slot !== undefined) assert.equal(waveform.slot, slot + 2);
    slot = waveform.slot;
    near(trigger, arrival(Math.round((trigger - 0.29) / period)), 0.00035);
    if (waveform.tickSource === 'estimated' || waveform.tockSource === 'estimated') estimates += 1;
    captures += 1;
  }

  assert.equal(captures, 35);
  assert.ok(estimates >= 8);
  assert.equal(analyzer.reading.impactTiming, false);
});

test('keeps the first pulse when a new earlier sound is confirmed on one strand only', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 2, beatError: 0.5 };
  const period = 3600 / watch.beatRate / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const pulse = (age, level, decay) => age >= 0 && age < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * age) * Math.exp(-age / decay) : 0;

  for (let offset = 0; offset < 26 * sampleRate; offset += 2048) {
    const samples = room(2048);
    for (let index = 0; index < samples.length; index++) {
      const time = (offset + index) / sampleRate;
      const beat = Math.floor((time - 0.29 + 0.03) / period);
      if (beat < 0) continue;
      const onset = 0.29 + beat * period + beat % 2 * watch.beatError / 1000;
      const age = time - onset;
      const impact = age - (0.011 + time * 0.00008 - beat % 2 * 0.0005);
      samples[index] += pulse(age, 0.007, 0.00032) + pulse(impact, 0.06, 0.00021);
      if (onset >= 13 && onset < 22 && beat % 2 === 0) samples[index] += pulse(age + 0.005, 0.007, 0.00032);
    }
    analyzer.push(samples);
    if (analyzer.time > 13) assert.equal(analyzer.reading?.impactTiming, false);
  }

  near(analyzer.reading.rate, watch.rate, 0.5);
  near(analyzer.reading.beatError, watch.beatError, 0.08);
});

test('relearns a visible first pulse when its sound changes within the locked reference', () => {
  const sampleRate = 48000;
  const beatRate = 25200;
  const period = 3600 / beatRate / (1 + 2 / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const arrival = beat => 0.29 + beat * period + beat % 2 * 0.0005;
  const pulse = (age, frequency, decay, level) => age >= 0 && age < 0.0016
    ? level * Math.sin(2 * Math.PI * frequency * age) * Math.exp(-age / decay) : 0;
  let originalPhases;

  for (let offset = 0; offset < 24 * sampleRate; offset += 2048) {
    const samples = room(2048);
    for (let index = 0; index < samples.length; index++) {
      const time = (offset + index) / sampleRate;
      const beat = Math.floor((time - 0.29 + 0.004) / period);
      if (beat < 0) continue;
      const onset = arrival(beat);
      const age = time - onset;
      const impact = age - (0.011 + time * 0.00008 - beat % 2 * 0.0005);
      samples[index] += pulse(impact, 3450, 0.00021, 0.06);
      samples[index] += onset < 12 ? pulse(age, 3450, 0.00032, 0.007) : pulse(age - 0.0009, 3400, 0.0009, 0.004);
    }
    analyzer.push(samples);
    if (analyzer.time > 11 && analyzer.time < 12) originalPhases = analyzer.unlockPhases;
    if (analyzer.time > 12) assert.equal(analyzer.reading?.impactTiming, false);
  }

  assert.ok(originalPhases);
  assert.notEqual(analyzer.unlockPhases, originalPhases);
  const trigger = analyzer.waveform.trigger / sampleRate;
  near(trigger, arrival(Math.round((trigger - 0.29) / period)) + 0.0009, 0.00065);
});

test('keeps the locked pulse when a louder neighboring pulse falls inside the timing window', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 9.8, beatError: 0.56 };
  const period = 3600 / watch.beatRate / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.0019 });
  const first = 0.29;
  const arrival = beat => first + beat * period + beat % 2 * watch.beatError / 1000;
  const pulse = (age, frequency) => age >= 0 && age < 0.0013
    ? Math.sin(2 * Math.PI * frequency * age) * Math.exp(-age / 0.00024) : 0;
  let captures = 0;

  for (let offset = 0; offset < 25 * sampleRate; offset += 997) {
    const samples = room(997);
    for (let index = 0; index < samples.length; index++) {
      const time = (offset + index) / sampleRate;
      const beat = Math.round((time - first) / period);
      if (beat < 0) continue;
      const age = time - arrival(beat);
      samples[index] += 0.045 * pulse(age, 4200);
      if (time > 9 && time < 23 && beat % 7 < 4) samples[index] += 0.065 * pulse(age + 0.0017, 5050);
    }

    const previous = analyzer.waveform;
    analyzer.push(samples);
    if (analyzer.time < 9.5 || analyzer.time > 23) continue;
    near(analyzer.reading?.rate, watch.rate, 0.2);
    if (!analyzer.waveform || analyzer.waveform === previous) continue;
    const trigger = analyzer.waveform.trigger / sampleRate;
    near(trigger, arrival(Math.round((trigger - first) / period)), 0.0006);
    captures += 1;
  }

  assert.ok(captures >= 43);
  const trace = analyzer.trace.filter(point => point.kind < 2 && point.time > 9.5 && point.time < 23);
  assert.ok(trace.length >= 85);
  for (const point of trace) near(point.time, arrival(Math.round((point.time - first) / period)), 0.0006);
});

test('matches the quieter click through nearby interference without shifting beat error', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 2, beatError: 0.5 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const background = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.003 });
  const pulse = (time, level, decay, frequency) => time >= 0 && time < 0.0013
    ? level * Math.sin(2 * Math.PI * frequency * time) * Math.exp(-time / decay) : 0;

  for (let offset = 0; offset < 26 * sampleRate; offset += 2048) {
    const samples = background(2048);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate - 0.29;
      const beat = Math.floor((time + 0.003) / period);
      if (beat < 0) continue;
      const onset = time - beat * period - beat % 2 * watch.beatError / 1000;
      samples[frame] += pulse(onset, 0.007, 0.00038, 3450) + pulse(onset - 0.011, 0.06, 0.00021, 3450);
      if ((beat * 93 % 211) % 5 < 2) {
        const lead = 0.00025 + (beat * 149 % 211) / 211 * 0.00075;
        samples[frame] += pulse(onset + lead, 0.007, 0.00016, 3500);
      }
    }
    analyzer.push(samples);
  }

  assert.equal(analyzer.reading?.beatRate, watch.beatRate);
  near(analyzer.reading.rate, watch.rate, 0.5);
  near(analyzer.reading.beatError, watch.beatError, 0.08);
  const points = analyzer.trace.filter(point => point.kind < 2 && point.time >= analyzer.time - 11);
  assert.ok(points.length >= 60);
  const phases = points.map(point => point.phase - watch.rate * point.time / 86.4);
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const centers = [0, 1].map(kind => median(phases.filter((_, i) => points[i].kind === kind)));
  const errors = phases.map((phase, i) => Math.abs(phase - centers[points[i].kind])).sort((a, b) => a - b);
  assert.ok(errors[Math.floor((errors.length - 1) * 0.8)] < 0.16);
});

test('reduces scatter from a variable lead-in while preserving real late beats', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 5, beatError: 0.48 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate, { beatRate: watch.beatRate });
  const background = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.002, hum: 0.006 });
  const isLate = beat => beat % 37 === 30;
  const pulse = (age, frequency, level, attack, decay) => age >= 0 && age < 0.0035
    ? level * Math.sin(2 * Math.PI * frequency * age) * (1 - Math.exp(-age / attack)) * Math.exp(-age / decay) : 0;

  for (let offset = 0; offset < 24 * sampleRate; offset += 2048) {
    const samples = background(2048);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate - 0.29;
      const beat = Math.floor((time + 0.003) / period);
      if (beat < 0) continue;
      const delay = time > 13 && isLate(beat) ? 0.00048 : 0;
      const age = time - beat * period - (beat % 2) * watch.beatError / 1000 - delay;
      samples[frame] += pulse(age, 3450, 0.08, 0.000064, 0.0003);
      if (beat * 17 % 11 < 5) samples[frame] += pulse(age + 0.0004, 3000, 0.028, 0.00008, 0.00016);
    }
    analyzer.push(samples);
  }

  near(analyzer.reading.rate, watch.rate, 0.2);
  near(analyzer.reading.beatError, watch.beatError, 0.06);
  const scatter = [0, 1].map(kind => {
    const strand = analyzer.trace.filter(point => point.kind === kind && point.time > 12);
    assert.ok(strand.length >= 38);
    const late = point => isLate(Math.round((point.time - 0.29) / period));
    const phase = point => point.phase - point.time * watch.rate / 86.4;
    const ordinary = strand.filter(point => !late(point)).map(phase).sort((a, b) => a - b);
    const center = ordinary[Math.floor(ordinary.length / 2)];
    const errors = ordinary.map(value => Math.abs(value - center)).sort((a, b) => a - b);
    const delayed = strand.filter(late);
    assert.ok(delayed.length > 0);
    assert.ok(delayed.every(point => phase(point) - center < -0.35));
    return errors[Math.floor(errors.length * 0.8)];
  });
  assert.ok(Math.max(...scatter) < 0.35);
  assert.ok(Math.min(...scatter) < 0.27);
});

test('keeps tick and tock on corresponding impacts when the loudest pulse differs', () => {
  const sampleRate = 48000;
  const watch = { beatRate: 25200, rate: 4, beatError: 0.5 };
  const period = (3600 / watch.beatRate) / (1 + watch.rate / 86400);
  const analyzer = new WatchAnalyzer(sampleRate);
  const background = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.0018 });
  const pulse = (time, level) => time >= 0 && time < 0.0013
    ? level * Math.sin(2 * Math.PI * 3450 * time) * Math.exp(-time / 0.00021) : 0;

  for (let offset = 0; offset < 20 * sampleRate; offset += 2048) {
    const samples = background(2048);
    for (let frame = 0; frame < samples.length; frame++) {
      const time = (offset + frame) / sampleRate - 0.29;
      const beat = Math.floor((time + 0.003) / period);
      if (beat < 0) continue;
      const onset = time - beat * period - beat % 2 * watch.beatError / 1000;
      samples[frame] += pulse(onset - 0.011, beat % 2 ? 0.06 : 0.035);
      if (beat % 2 === 0) samples[frame] += pulse(onset - 0.004, 0.041);
    }
    analyzer.push(samples);
  }

  assert.equal(analyzer.reading?.beatRate, watch.beatRate);
  assert.equal(analyzer.reading.impactTiming, true);
  near(analyzer.reading.rate, watch.rate, 0.5);
  near(analyzer.reading.beatError, watch.beatError, 0.08);
  const beats = analyzer.trace.filter(point => point.kind < 2);
  assert.ok(beats.length > 100);
  for (const point of beats) {
    const slot = Math.round((point.time - 0.29) / period);
    const expected = 0.29 + slot * period + slot % 2 * watch.beatError / 1000 + 0.011;
    near(point.time, expected, 0.0005);
  }
});

test('requires a shared lift time and separates nearby locking rises for amplitude', () => {
  const beatRate = 21600;
  const period = 3600 / beatRate;
  const lift = 0.0108;
  const expectedAmplitude = 26 / Math.sin(Math.PI * lift / (2 * period));
  const click = (age, { delay, level, decay = 0.00022, frequency = 4200 }) => {
    const time = age - delay;
    return time >= 0 && time < 0.018
      ? level * Math.sin(2 * Math.PI * frequency * time) * Math.exp(-time / decay) : 0;
  };
  const locking = { delay: lift, level: 0.064 };
  const shorter = { delay: 0.0089, level: 0.064 };
  const merged = [{ delay: 0.0088, level: 0.029, decay: 0.00115 }, { ...locking, decay: 0.00060 }];
  const referenceLift = 0.01124;
  const shallow = [{ delay: 0.00812, level: 0.040, decay: 0.004 }, { delay: referenceLift, level: 0.064, decay: 0.00057 }];
  const ringing = [{ delay: 0.00812, level: 0.052, decay: 0.008 },
    { delay: referenceLift, level: 0.014, decay: 0.0006, frequency: 10000 }];
  const ringingOnset = [{ delay: 0, level: 0.035, decay: 0.009 }, { delay: 0.0046, level: 0.047 }];
  const quietLocking = [{ ...ringing[1] }];
  const faint = { delay: referenceLift, frequency: 4800, level: 0.0035, decay: 0.00026 };
  const longLocking = { delay: referenceLift, frequency: 4800, level: 0.045, decay: 0.007 };
  const firstOnly = [{ delay: 0, level: 0.05 }];
  const middle = { delay: 0.0046, level: 0.03 };
  const clearEnding = [middle, { delay: referenceLift, level: 0.028 }];
  const mergedOpening = [{ delay: 0, level: 0.071, decay: 0.002 },
    { delay: 0.0032, level: 0.029, frequency: 9750, decay: 0.00054 }];
  const quietEnding = [{ delay: 0.0088, level: 0.025, frequency: 9800, decay: 0.00044 }];
  const referenceAmplitude = 26 / Math.sin(Math.PI * referenceLift / (2 * period));
  const fixtures = [
    { endings: [[shorter], [locking]], amplitude: null },
    { endings: [[{ delay: 0.007, level: 0.036 }, { ...locking, level: 0.049 }],
      [{ ...shorter, level: 0.074 }, { ...locking, level: 0.049 }]], amplitude: expectedAmplitude },
    { endings: [merged, merged], amplitude: expectedAmplitude },
    { endings: [shallow, shallow], amplitude: referenceAmplitude },
    { endings: [ringing, ringing], amplitude: referenceAmplitude },
    { endings: [ringing, [{ ...locking, delay: referenceLift }]], amplitude: referenceAmplitude },
    { endings: [[shorter], ringing], amplitude: null },
    { endings: [[shorter], []], amplitude: null },
    { openings: ringingOnset, endings: [quietLocking, quietLocking], amplitude: referenceAmplitude },
    { openings: ringingOnset.slice(0, 1), endings: [quietLocking, quietLocking], amplitude: null },
    { endings: [[faint], [faint]], amplitude: referenceAmplitude, beatError: 0.3 },
    { endings: [[longLocking], [faint]], amplitude: referenceAmplitude, beatError: 0.3, sampleRate: 44100 },
    { endings: [[faint], [{ ...faint, delay: referenceLift + 0.003 }]], amplitude: null },
    { endings: [[faint], []], amplitude: null },
    { endings: Array.from({ length: 2 }, () => [faint, { ...faint, delay: referenceLift + 0.006 }]), amplitude: null },
    { openings: firstOnly, endings: [clearEnding, [faint]], amplitude: referenceAmplitude, beatError: 0.3 },
    { openings: firstOnly, endings: [[faint], [middle, faint]], amplitude: referenceAmplitude, beatError: 0.3, sampleRate: 44100 },
    { openings: firstOnly, endings: [clearEnding, []], amplitude: null },
    { openings: firstOnly, endings: [clearEnding, [{ ...faint, delay: referenceLift + 0.003 }]], amplitude: null },
    { openings: firstOnly, endings: [clearEnding, [faint, { ...faint, delay: referenceLift + 0.006 }]], amplitude: null },
    { openings: firstOnly, endings: [[faint], [faint]], amplitude: null },
    { openings: mergedOpening, endings: [quietEnding, quietEnding],
      amplitude: 26 / Math.sin(Math.PI * quietEnding[0].delay / (2 * period)), beatError: 0.3 },
    { openings: [{ ...mergedOpening[0], decay: 0.0035 }, mergedOpening[1]], endings: [[], []], amplitude: null },
  ];

  const defaultOpenings = [{ delay: 0, level: 0.012 }, { delay: 0.0046, level: 0.03 }];
  for (const { openings = defaultOpenings, endings, amplitude, beatError, sampleRate = 48000 } of fixtures) {
    const analyzer = new WatchAnalyzer(sampleRate, { beatRate });
    const room = createWatchAudio(sampleRate, { pulseCount: 0, noise: 0.002 });
    const first = 0.29;
    const pulses = endings.map(ending => [...openings, ...ending]);
    while (analyzer.time < 16) {
      const start = analyzer.sample;
      const samples = room(997);
      for (let i = 0; i < samples.length; i++) {
        const time = (start + i) / sampleRate;
        const beat = Math.round((time - first) / period);
        if (beat < 0) continue;
        const side = beat % 2;
        const age = time - first - beat * period - side * 0.0003;
        for (const pulse of pulses[side]) samples[i] += click(age, pulse);
      }
      const previous = analyzer.reading;
      analyzer.push(samples);
      if (analyzer.time < 8 || analyzer.reading === previous) continue;
      assert.equal(analyzer.reading?.beatRate, beatRate);
      if (amplitude == null) assert.equal(analyzer.reading.amplitude, null, JSON.stringify({ endings, time: analyzer.time }));
      else near(analyzer.reading.amplitude, amplitude, 4);
    }

    assert.equal(analyzer.reading?.beatRate, beatRate);
    near(analyzer.reading.rate, 0, 0.4);
    if (beatError != null) near(analyzer.reading.beatError, beatError, 0.08);
  }
});

test('does not estimate amplitude from two equally plausible recurring locking times', () => {
  const reading = analyzeLiftPattern(DEMO, { extraPulse: (_beat, lift) => lift + 0.006 });
  assert.equal(reading.beatRate, DEMO.beatRate);
  assert.equal(reading.amplitude, null);
});

test('does not report a watch for unrelated noise or a mismatched half-rate setting', () => {
  const noise = analyze(48000, { pulseCount: 0, noise: 0.02, hum: 0.20, interference: true });
  assert.equal(noise.reading, null);
  const wrong = analyze(48000, {}, { beatRate: 14400 });
  assert.equal(wrong.reading, null);
});

test('drops a stale lock when the sound stops', () => {
  const analyzer = analyze(48000);
  assert.ok(analyzer.reading);
  assert.ok(analyzer.waveform);
  for (let i = 0; i < 38; i++) analyzer.push(new Float32Array(2048));
  assert.equal(analyzer.reading, null);
  assert.deepEqual(analyzer.trace, []);
  assert.equal(analyzer.waveform, null);
  assert.ok(analyzer.previewWaveform);
});
