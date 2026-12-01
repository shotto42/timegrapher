import assert from 'node:assert/strict';
import test from 'node:test';
import { InputClock } from '../app/input-clock.mjs';
import { WatchAnalyzer } from '../app/analyzer.mjs';
import { createWatchAudio, DEMO } from '../app/demo.mjs';

const sampleRate = 48000;
const packetSize = 480;

function feedClock(clock, start, seconds, stamp) {
  const packets = seconds * sampleRate / packetSize;
  let scale;
  for (let packet = 0; packet < packets; packet++) {
    const elapsed = start + packet * packetSize / sampleRate;
    scale = clock.observe(packetSize, Math.round(stamp(elapsed, packet) * 1e6));
  }
  return scale;
}

test('measures the input sample clock despite packet timestamp jitter', () => {
  const clock = new InputClock(sampleRate);
  const scale = 1.00008;
  const result = feedClock(clock, 0, 46, (time, packet) =>
    120 + time * scale + (packet * 17 % 67 - 33) * 0.000003);
  assert.ok(result !== null && Math.abs(result - scale) < 0.000002);
});

test('reacquires the clock after missing packets and rejects unstable timestamps', () => {
  const clock = new InputClock(sampleRate);
  const stamp = time => 120 + time * 1.00008;
  assert.ok(feedClock(clock, 0, 40, stamp));
  assert.equal(clock.observe(packetSize, Math.round(stamp(40.01) * 1e6)), null);
  assert.equal(feedClock(clock, 40.02, 25, stamp), null);
  assert.ok(feedClock(clock, 65.02, 25, stamp));

  const unstable = new InputClock(sampleRate);
  assert.equal(feedClock(unstable, 0, 46, time => stamp(time) + 0.00065 * Math.sin(time)), null);
});

test('corrects the daily rate and the trace slope for a slow capture clock', () => {
  const scale = 1.0001;
  const clock = new InputClock(sampleRate);
  const correction = feedClock(clock, 0, 46, time => time * scale);
  const analyzer = new WatchAnalyzer(sampleRate);
  analyzer.clockScale = correction;
  const audio = createWatchAudio(sampleRate / scale, { jitter: 0 });
  for (let offset = 0; offset < sampleRate * 26; offset += 2048) analyzer.push(audio(2048));

  assert.ok(Math.abs(analyzer.reading.rate - DEMO.rate) < 0.4);
  const ticks = analyzer.trace.filter(point => point.kind === 0);
  const slope = (ticks.at(-1).phase - ticks[0].phase) / (ticks.at(-1).time - ticks[0].time);
  assert.ok(Math.abs(slope - DEMO.rate / 86.4) < 0.03);
});

test('rejects a timestamp step that looks like drift in the overall fit', () => {
  const clock = new InputClock(sampleRate);
  const result = feedClock(clock, 0, 31, time => 120 + time + (time >= 15.5 ? 0.0004 : 0));
  assert.equal(result, null);
});
